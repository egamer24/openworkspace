/** Sent mail: storing it, handing it to Email Sending once at a time, and its delivery statuses. */
import { and, eq } from "drizzle-orm";

import { sendArchived } from "../mail/archive";
import { refreshDownloadLinks } from "../mail/download-links";
import { prepareOutboundDelivery } from "../mail/outbound-delivery";
import { storedMessageId } from "../mail/rfc";
import { rawMessageKey } from "../mail/storage-keys";
import { storeEmail } from "./email-index";
import * as mailboxStorage from "./mailbox-storage";
import type { RecipientDeliveryStatus } from "./model";
import {
  hasPendingOfficePreviews,
  prepareOfficePreviews,
} from "./office-preview-jobs";
import { blocksForLeavingSpam, leaveSpam } from "./placement";
import { drafts, emails } from "./schema";
import type { Email, NewEmail } from "./schema";
import type {
  SendingDraft,
  SubmitOutgoingResult,
  TransportUpdate,
  MailboxContext,
} from "./support";
import { ALARM_WAKE_DELAY_MS, errorMessage } from "./support";

/**
 * Stores a message to send and sends it, once per id: the same request
 * again gets the stored message. The send runs outside any block, so a
 * long one holds up neither the mailbox nor itself (a block is reset
 * after 30 seconds); `sending` keeps one send per message at a time.
 */
export async function submitOutgoing(
  m: MailboxContext,
  input: NewEmail,
  userId: string,
  draft?: SendingDraft
) {
  if (
    input.direction !== "outgoing" ||
    input.transportState !== "unconfirmed"
  ) {
    throw new Error("Only unconfirmed outgoing messages can be submitted");
  }

  if (!input.requestFingerprint) {
    throw new Error("An outgoing request fingerprint is required");
  }

  const email = prepareOfficePreviews(input);

  // A reply from Spam judges its senders, but not blocked ones: the
  // workspace's blocks are read first, only then. Unreadable, the reply
  // judges nobody rather than fail to send.
  const workspaceBlocks = await blocksForLeavingSpam(m, [
    { conversationIds: [email.conversationId], mailboxState: "active" },
  ]);

  if (draft || hasPendingOfficePreviews(email)) {
    await m.scheduleAlarm(Date.now() + ALARM_WAKE_DELAY_MS);
  }

  const submission = m.db.transaction((tx) => {
    const existing = tx
      .select()
      .from(emails)
      .where(eq(emails.id, email.id))
      .all()[0];

    if (existing) {
      const sameRequest =
        existing.direction === "outgoing" &&
        existing.requestFingerprint === email.requestFingerprint;

      return {
        outcome: sameRequest ? "existing" : "conflict",
        email: existing,
      } satisfies SubmitOutgoingResult;
    }

    // Consume exactly the version being sent in the transaction that queues delivery.
    if (draft) {
      const match = and(
        eq(drafts.userId, userId),
        eq(drafts.id, draft.id),
        eq(drafts.version, draft.version)
      );

      const current = tx
        .select({ attachments: drafts.attachments })
        .from(drafts)
        .where(match)
        .get();

      if (!current) return { outcome: "draftChanged" as const, email: null };

      if (!draft.keep) {
        tx.delete(drafts).where(match).run();
        mailboxStorage.queueObjectDeletions(
          m,
          current.attachments.map((file) => file.r2Key)
        );
      }
    }

    // A reply sent from Spam brings its conversation out, as Not spam does
    // (`leaveSpam`), and goes where that mail now is: the thread it was
    // kept out of, when it rejoined one.
    const { places, verdicts } = leaveSpam(
      m,
      [email.conversationId],
      { mailboxState: "active" },
      { userId, trustSenders: true, workspaceBlocks }
    );

    storeEmail(tx, m.state.storage.sql, {
      ...email,
      conversationId: places[0]?.conversationId ?? email.conversationId,
    });

    const inserted = tx
      .select()
      .from(emails)
      .where(eq(emails.id, email.id))
      .all()[0];

    if (!inserted) throw new Error("Outgoing message was not persisted");

    return {
      outcome: "inserted",
      email: inserted,
      verdicts,
    } satisfies SubmitOutgoingResult;
  });

  if (submission.outcome !== "inserted") return submission;
  m.forgetParticipants();

  const result = {
    ...submission,
    email: await deliverOutgoing(m, submission.email.id),
  };

  void m.announce();

  return result;
}

/** Sends a failed or unconfirmed message again; null when it is neither, or is being sent. */
export async function resendOutgoing(
  m: MailboxContext,
  id: string,
  origin: string
) {
  if (m.sending.has(id)) return null;
  const email = m.getEmail(id);

  if (
    !email ||
    email.direction !== "outgoing" ||
    !["failed", "unconfirmed"].includes(email.transportState)
  ) {
    return null;
  }

  m.sending.add(id);

  try {
    const links = await refreshDownloadLinks(
      m.env,
      m.state.id.name ?? "",
      email,
      origin
    );

    const current = m.getEmail(id);

    if (!current) {
      if (links?.bodyHtmlR2Key) {
        await mailboxStorage.forgetObjects(m, [links.bodyHtmlR2Key]);
      }

      return null;
    }

    const [pending] = m.db
      .update(emails)
      .set({
        ...(links && {
          rawMimeR2Key: null,
          rawSize: null,
          sentAt: null,
          bodyText: links.bodyText,
          preview: links.bodyText.replaceAll(/\s+/gu, " ").trim().slice(0, 220),
          bodyHtmlR2Key: links.bodyHtmlR2Key,
          attachmentsJson: current.attachmentsJson.map((file) => ({
            ...file,
            ...links.replacements.get(file.id),
          })),
        }),
        transportState: "unconfirmed",
        messageIdHeader: null,
        transportError: null,
        deliveryStatusJson: [],
        backupSha256: null,
      })
      .where(eq(emails.id, id))
      .returning()
      .all();

    if (!pending) return null;

    const obsolete = [
      links && current.rawMimeR2Key,
      links && current.bodyHtmlR2Key,
    ].filter((key): key is string => Boolean(key));

    await mailboxStorage.forgetObjects(m, obsolete);

    const result = await sendUnconfirmed(
      m,
      pending,
      `${id}~${crypto.randomUUID()}`
    );

    void m.announce();

    return result;
  } finally {
    m.sending.delete(id);
  }
}

export function updateTransport(
  m: MailboxContext,
  id: string,
  update: TransportUpdate
) {
  const result = m.db
    .update(emails)
    .set({
      backupSha256: null,
      transportState: update.state,
      messageIdHeader: storedMessageId(update.messageIdHeader),
      transportError: update.error,
    })
    .where(and(eq(emails.id, id), eq(emails.direction, "outgoing")))
    .returning({ id: emails.id })
    .all();

  return result.length > 0;
}

export function recordDeliveryStatus(
  m: MailboxContext,
  messageIdHeader: string,
  status: RecipientDeliveryStatus
) {
  // Sent here: a copy that came back (Cc to itself) has the same Message-ID.
  const email =
    m.db
      .select()
      .from(emails)
      .where(
        and(
          eq(emails.messageIdHeader, storedMessageId(messageIdHeader) ?? ""),
          eq(emails.direction, "outgoing")
        )
      )
      .all()[0] ?? null;

  if (!email) return "not_found" as const;

  const existing = email.deliveryStatusJson.find(
    (item) => item.recipient === status.recipient
  );

  if (existing?.eventId === status.eventId) return "duplicate" as const;

  if (existing && existing.eventAt > status.eventAt) return "stale" as const;

  const next = [
    ...email.deliveryStatusJson.filter(
      (item) => item.recipient !== status.recipient
    ),
    status,
  ];

  m.db
    .update(emails)
    .set({ deliveryStatusJson: next })
    .where(eq(emails.id, email.id))
    .run();
  void m.announce();

  return "updated" as const;
}

export async function deliverOutgoing(m: MailboxContext, id: string) {
  const message = m.getEmail(id);

  if (
    !message ||
    message.direction !== "outgoing" ||
    message.transportState !== "unconfirmed"
  ) {
    throw new Error("Unconfirmed outgoing message was not found");
  }

  if (m.sending.has(id)) return message;
  m.sending.add(id);

  try {
    return await sendUnconfirmed(m, message, id);
  } finally {
    m.sending.delete(id);
  }
}

async function sendUnconfirmed(
  m: MailboxContext,
  message: Email,
  attemptId: string
) {
  const { id } = message;

  let delivery: Awaited<ReturnType<typeof prepareOutboundDelivery>>;

  try {
    delivery = await prepareOutboundDelivery(m.env, message);
  } catch (error) {
    updateTransport(m, message.id, {
      state: "failed",
      error: errorMessage(error),
    });
    const failed = m.getEmail(id);

    if (!failed) {
      throw new Error("Failed message was not persisted", { cause: error });
    }

    return failed;
  }

  let sent = false;

  try {
    const mailboxId = m.state.id.name ?? "unknown-mailbox";

    const result = await sendArchived(
      m.env,
      {
        id: attemptId,
        mailboxId,
        rawKey: rawMessageKey(mailboxId, attemptId),
      },
      delivery,
      // Recorded the moment Email Sending took it: a copy that comes back
      // (a list's, Cc to itself) is then known as this message, and a
      // restart can't leave it looking unsent.
      ({ messageId }) => {
        sent = true;
        updateTransport(m, message.id, {
          state: "submitted",
          messageIdHeader: messageId,
          error: null,
        });
      }
    );

    if (result.rawKey) {
      // The message as sent: what backups, JMAP and the archive read. Its
      // row deleted meanwhile (deleted for good while sending), the copy
      // has nothing to keep it: delete it.
      const kept = m.db
        .update(emails)
        .set({
          rawMimeR2Key: result.rawKey,
          rawSize: result.rawSize,
          sentAt: result.sentAt,
          backupSha256: null,
        })
        .where(eq(emails.id, message.id))
        .returning({ id: emails.id })
        .all();

      if (!kept.length) {
        await mailboxStorage.forgetObjects(m, [result.rawKey]);
      } else if (
        message.rawMimeR2Key &&
        message.rawMimeR2Key !== result.rawKey
      ) {
        await mailboxStorage.forgetObjects(m, [message.rawMimeR2Key]);
      }
    }
  } catch (error) {
    // Sent, then a copy failed: it stays sent.
    if (!sent) {
      updateTransport(m, message.id, {
        state: "unconfirmed",
        error: errorMessage(error),
      });
    }
  }

  // Deleted for good while it was being sent: answer with it as sent.
  return (
    m.getEmail(id) ?? {
      ...message,
      transportState: sent ? "submitted" : message.transportState,
    }
  );
}
