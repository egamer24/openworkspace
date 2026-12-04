/** Incoming mail: the delivery queue, screening and classification, storing it, and what follows (notifications, auto-reply). */
import {
  aiObjectRunner,
  createId,
  deferWebhookTask,
  queueWebhookEvent,
} from "@open-workspace/core/module";
import type { AiModel } from "@open-workspace/core/module";
import { and, asc, eq, lte, isNotNull, or, sql } from "drizzle-orm";

import type { MailboxPushJob } from "../../shared/mail";
import {
  EMAIL_RECEIVED_EVENT,
  EMAIL_WEBHOOK_SOURCE,
  emailWebhookEventId,
} from "../../shared/webhooks";
import {
  classifyInboundEmail,
  EmailAiClassificationError,
  MAILBOX_AI_MAX_ATTEMPTS,
} from "../mail/ai-classification";
import { classificationSignals } from "../mail/classification-signals";
import type { ClassificationSignals } from "../mail/classification-signals";
import { deliveryFacts } from "../mail/delivery-facts";
import {
  inboundMessageId,
  MissingRawMimeError,
  prepareInboundEmail,
  prepareUnprocessableInboundEmail,
  rawMessageId,
  readInboundRawMime,
  UnprocessableInboundEmailError,
} from "../mail/inbound";
import { messageSecurity } from "../mail/message-security";
import type { RuleOutcome } from "../mail/rules";
import { spamhausDqsKey, workspaceIdentity } from "../mail/security-settings";
import type { WorkspaceIdentity } from "../mail/security-settings";
import { collectSenderIntel } from "../mail/sender-intel";
import { messagePrefix } from "../mail/storage-keys";
import {
  screenSender,
  workspaceFeedbackSummary,
} from "../mail/workspace-safety";
import { storeEmail } from "./email-index";
import { decideDelivery } from "./inbound-decision";
import * as autoReplies from "./mailbox-auto-reply";
import * as mailboxRules from "./mailbox-rules";
import * as mailboxStorage from "./mailbox-storage";
import type {
  EmailAiClassification,
  EmailScreening,
  SenderIntel,
} from "./model";
import { prepareOfficePreviews } from "./office-preview-jobs";
import { fileConversations } from "./placement";
import {
  conversations,
  emailReadStates,
  emails,
  folders,
  pendingInbound,
} from "./schema";
import type { Email, NewEmail, PendingInbound } from "./schema";
import {
  senderFeedbackSummary,
  senderHistory,
  senderStatuses,
} from "./senders";
import type {
  InboundDeliveryInput,
  InboundScreening,
  MailboxContext,
} from "./support";
import {
  ALARM_WAKE_DELAY_MS,
  INBOUND_ALARM_BATCH_SIZE,
  MAX_UNFINISHED_INBOUND_ATTEMPTS,
  isPastRetryAge,
  retryDelay,
} from "./support";

export function queueIncomingNotification(m: MailboxContext, email: Email) {
  if (email.direction !== "incoming") return;
  const sender = email.fromJson[0];

  const job: MailboxPushJob = {
    type: "dispatch",
    mailboxId: m.state.id.name ?? "unknown-mailbox",
    messageId: email.id,
    occurredAt: Date.now(),
    sender: sender?.name || sender?.address || "Unknown sender",
    subject: email.subject,
  };

  return m.env.PUSH_NOTIFICATIONS.send(job);
}

export function retryStoredInboundNotification(
  m: MailboxContext,
  job: PendingInbound,
  now: number,
  cause: unknown
) {
  if (isPastRetryAge(job, now)) {
    m.db.delete(pendingInbound).where(eq(pendingInbound.id, job.id)).run();
    console.error(
      `Stopped retrying notification for inbound delivery ${job.id}`,
      cause
    );

    return;
  }

  const attempts = job.attempts + 1;
  m.db
    .update(pendingInbound)
    .set({
      attempts,
      nextAttemptAt: new Date(now + retryDelay(attempts)),
    })
    .where(eq(pendingInbound.id, job.id))
    .run();
  console.error(
    `Could not queue notification for inbound delivery ${job.id}`,
    cause
  );
}

/**
 * What follows storing a delivery: its webhook, the update, the push
 * notification and the auto-reply, then the delivery is done. Until then
 * the pending row stays, so a killed alarm runs these again; the
 * auto-reply log keeps a sender to one reply.
 *
 * `autoReply` is the message's MIME to answer, `"read"` to read it again
 * (a retry), or null for an unreadable message, which isn't answered.
 */
export async function finishStoredInbound(
  m: MailboxContext,
  job: PendingInbound,
  email: Email,
  now: number,
  announce: boolean,
  autoReply: ArrayBuffer | "read" | null
) {
  try {
    const mailboxId = m.state.id.name ?? "unknown-mailbox";
    deferWebhookTask(() =>
      queueWebhookEvent(m.env, {
        eventId: emailWebhookEventId(EMAIL_RECEIVED_EVENT, mailboxId, email.id),
        eventType: EMAIL_RECEIVED_EVENT,
        occurredAt: email.timelineAt.getTime(),
        source: {
          kind: EMAIL_WEBHOOK_SOURCE,
          resourceId: mailboxId,
          messageId: email.id,
        },
      })
    );

    if (announce) void m.announce({ delivered: true });

    const conversation = m.db
      .select({ mailboxState: conversations.mailboxState })
      .from(conversations)
      .where(eq(conversations.id, email.conversationId))
      .all()[0];

    // Only Inbox and custom folders notify: at delivery a conversation is
    // elsewhere only because spam screening or a rule put it there. Mail a
    // rule marked read for everyone doesn't notify either.
    const markedRead = m.db
      .select({ emailId: emailReadStates.emailId })
      .from(emailReadStates)
      .where(eq(emailReadStates.emailId, email.id))
      .limit(1)
      .all()[0];

    if (conversation?.mailboxState === "active" && !markedRead) {
      await queueIncomingNotification(m, email);
    }

    if (autoReply) {
      // Never able to fail the delivery.
      await (
        autoReply === "read"
          ? readInboundRawMime(m.env, job)
          : Promise.resolve(autoReply)
      )
        .then((rawMime) => autoReplies.maybeAutoReply(m, job, email, rawMime))
        .catch((error) => {
          console.error(`Auto-reply check failed for ${email.id}`, error);
        });
    }

    m.db.delete(pendingInbound).where(eq(pendingInbound.id, job.id)).run();
  } catch (error) {
    retryStoredInboundNotification(m, job, now, error);
  }
}

export async function enqueueInbound(
  m: MailboxContext,
  input: InboundDeliveryInput
) {
  const receivedAt = new Date(input.receivedAt);

  if (Number.isNaN(receivedAt.getTime())) {
    throw new Error("Inbound delivery has an invalid receipt time");
  }

  if (m.state.id.name && m.state.id.name !== input.mailboxId) {
    throw new Error("Inbound delivery targeted the wrong mailbox object");
  }

  const queuedAt = new Date();
  // Keep the alarm just ahead of the due time. Scheduling it for "now" can
  // wake it on the setAlarm await before the synchronous insert below runs.
  const alarmAt = queuedAt.getTime() + ALARM_WAKE_DELAY_MS;
  await m.scheduleAlarm(alarmAt);
  const messageId = inboundMessageId(input.id);

  const queued = m.db.transaction((tx) => {
    const existing = tx
      .select({ id: emails.id })
      .from(emails)
      .where(eq(emails.id, messageId))
      .all()[0];

    if (existing) return false;

    const result = tx
      .insert(pendingInbound)
      .values({
        id: input.id,
        rawObjectKey: input.rawObjectKey,
        envelopeFrom: input.envelopeFrom,
        envelopeTo: input.envelopeTo,
        listAddress: input.listAddress ?? null,
        receivedAt,
        nextAttemptAt: queuedAt,
      })
      .onConflictDoNothing()
      .returning({ id: pendingInbound.id })
      .all();

    return result.length > 0;
  });

  // An alarm finishing meanwhile may have dropped its own wake (see
  // `scheduleRemainingWork`) before it could see this row.
  if (queued) await m.scheduleAlarm(alarmAt);

  return { messageId, queued };
}

/**
 * DNS intelligence and receiver signals for a parsed delivery, gathered
 * before AI classification so the model can use them. The signals fail
 * open; the sender screen doesn't (`screenSender` throws, and the delivery
 * is retried).
 */
export async function inboundSenderSignals(
  m: MailboxContext,
  email: NewEmail,
  links: string[]
) {
  let identity: WorkspaceIdentity = { domains: [], names: new Map() };
  let dqsKey: string | null = null;
  const from = email.fromJson[0] ?? { address: "", name: null };

  const block = await screenSender(
    m.env.DB,
    { from: from.address, envelopeFrom: email.envelopeFrom ?? null },
    m.db
  );

  try {
    [identity, dqsKey] = await Promise.all([
      workspaceIdentity(m.env.DB),
      spamhausDqsKey(m.env),
    ]);
  } catch (error) {
    console.error("Could not read workspace identity for sender checks", error);
  }

  const stored = email.authenticationResultsJson;
  const authentication = stored ?? null;

  const status = from.address
    ? senderStatuses(m.db, [from.address]).get(from.address.toLocaleLowerCase())
    : undefined;

  const trusted = Boolean(status?.trustedAt) && !block;
  let intel: SenderIntel | null = null;

  try {
    intel = await collectSenderIntel({
      authentication,
      fromAddress: from.address,
      linkDomains: links,
      workspaceDomains: identity.domains,
      dqsKey,
      bucket: m.env.MAIL_STORAGE,
    });
  } catch (error) {
    console.error(
      `Could not collect sender intelligence for ${email.id}`,
      error
    );
  }

  const history = senderHistory(m.db, [from.address]).get(
    from.address.toLocaleLowerCase()
  );

  const delivery = deliveryFacts({
    authentication,
    deliveredTo: email.envelopeTo ?? null,
    to: (email.toJson ?? []).map((item) => item.address),
    cc: (email.ccJson ?? []).map((item) => item.address),
    listId: email.listId ?? null,
    workspaceDomains: identity.domains,
    isKnownAddressee: (address) => isKnownAddressee(m, address),
  });

  const security = messageSecurity({
    fromAddress: from.address,
    fromName: from.name,
    authentication,
    listUnsubscribe: null,
    workspaceDomains: identity.domains,
    internalNames: identity.names,
    intel,
    // Counted as if this message were already stored.
    history: {
      inboundCount: (history?.inboundCount ?? 0) + 1,
      outboundCount: history?.outboundCount ?? 0,
    },
    replyTo: (email.replyToJson ?? []).map((item) => item.address),
    listId: email.listId ?? null,
    delivery,
    trusted,
  });

  const screening: InboundScreening = { block, trusted };

  let workspaceFeedback: Awaited<
    ReturnType<typeof workspaceFeedbackSummary>
  > | null = null;

  const mailboxId = m.state.id.name;

  if (from.address && mailboxId && !block) {
    try {
      workspaceFeedback = await workspaceFeedbackSummary(
        m.env.DB,
        mailboxId,
        from.address
      );
    } catch (error) {
      console.error(`Could not read workspace feedback for ${email.id}`, error);
    }
  }

  return {
    intel,
    delivery,
    screening,
    signals: classificationSignals({
      authentication,
      intel,
      firstTimeSender: security.firstTimeSender,
      warnings: security.warnings,
      feedback: from.address ? senderFeedbackSummary(m.db, from.address) : null,
      workspaceFeedback,
      delivery,
    }),
  };
}

/** Mail written to this address already reached the mailbox from at least two senders. */
export function isKnownAddressee(m: MailboxContext, address: string) {
  const sender = sql<string>`lower(json_extract(${emails.fromJson}, '$[0].address'))`;

  const recipientIs = (column: typeof emails.toJson | typeof emails.ccJson) =>
    sql`exists (select 1 from json_each(${column}) recipient
      where lower(json_extract(recipient.value, '$.address')) = ${address.toLocaleLowerCase()})`;

  const matches = m.db
    .selectDistinct({ sender })
    .from(emails)
    .where(
      and(
        eq(emails.direction, "incoming"),
        isNotNull(sender),
        or(recipientIs(emails.toJson), recipientIs(emails.ccJson))
      )
    )
    .limit(2)
    .all();

  return matches.length === 2;
}

export async function classifyInbound(
  m: MailboxContext,
  rawMime: ArrayBuffer,
  signals: ClassificationSignals | null,
  offerFolders: boolean
) {
  let ai: AiModel | null;

  try {
    ai = await m.classificationModel();
  } catch (error) {
    throw new EmailAiClassificationError(
      "The classification model is misconfigured",
      { cause: error }
    );
  }

  if (!ai) return null;
  const configuration = mailboxRules.aiConfiguration(m);

  // A rule already decided where the message goes: the model only
  // judges spam.
  const customFolders = offerFolders
    ? m.db
        .select({ id: folders.id, name: folders.name })
        .from(folders)
        .orderBy(asc(folders.sortOrder), asc(folders.name))
        .all()
    : [];

  return classifyInboundEmail({
    rawMime,
    folders: customFolders,
    configuration,
    signals,
    model: ai.id,
    run: aiObjectRunner(ai),
  });
}

/**
 * Stores an incoming message where decideDelivery puts it, in one
 * transaction with its conversation's placement and a rule's "Mark read"
 * for `readers`, so a retry never finds the message stored but not filed.
 */
export function insertClassifiedInboundEmail(
  m: MailboxContext,
  input: NewEmail,
  screening: InboundScreening,
  rules: RuleOutcome | null,
  classification: EmailAiClassification | null,
  readers: readonly string[]
) {
  const prepared = prepareOfficePreviews(input);

  const stored = m.db.transaction((tx) => {
    const folderExists = (folderId: string) =>
      tx
        .select({ id: folders.id })
        .from(folders)
        .where(eq(folders.id, folderId))
        .all().length > 0;

    // The conversation its threading headers name (the sender chose them).
    const parent = tx
      .select({
        state: conversations.mailboxState,
        folderId: conversations.folderId,
      })
      .from(conversations)
      .where(eq(conversations.id, prepared.conversationId))
      .all()[0];

    const startsConversation = !tx
      .select({ id: emails.id })
      .from(emails)
      .where(
        and(
          eq(emails.conversationId, prepared.conversationId),
          eq(emails.direction, "incoming")
        )
      )
      .limit(1)
      .all()[0];

    // AI sorting's folder, if it still exists.
    const sorted =
      classification?.folderId && !folderExists(classification.folderId)
        ? { ...classification, folderId: null }
        : classification;

    const placement = decideDelivery({
      blocked: Boolean(screening.block),
      trusted: screening.trusted,
      authenticated: input.authenticationResultsJson?.verdict === "verified",
      rules,
      classification: sorted,
      parent: parent ?? null,
      startsConversation,
      folderExists,
    });

    // Spam or Trash kept apart records the conversation it named, to
    // rejoin it when moved out (rejoinSplitConversations).
    const email = placement.split
      ? {
          ...prepared,
          conversationId: createId("conv"),
          splitFromConversationId:
            placement.state === "spam" || placement.state === "trash"
              ? prepared.conversationId
              : null,
        }
      : prepared;

    const inserted = storeEmail(tx, m.state.storage.sql, {
      ...email,
      aiClassificationJson: sorted,
    });

    if (!inserted) return null;

    fileConversations(
      m.state.storage.sql,
      [email.conversationId],
      { mailboxState: placement.state, folderId: placement.folderId },
      { stored: true }
    );

    if (placement.markRead) {
      const readAt = new Date();

      for (const userId of new Set(readers)) {
        tx.insert(emailReadStates)
          .values({ userId, emailId: inserted.id, readAt })
          .onConflictDoNothing()
          .run();
      }
    }

    return (
      tx.select().from(emails).where(eq(emails.id, inserted.id)).all()[0] ??
      null
    );
  });

  m.forgetParticipants();

  return stored;
}

/**
 * One message reaches a person once: a copy from a team list is dropped when
 * the same message already arrived directly (or the reverse), and a list
 * copy of the person's own post is dropped next to the sent message.
 */
export function isDuplicateDelivery(
  m: MailboxContext,
  job: PendingInbound,
  rawMime: ArrayBuffer
) {
  const messageId = rawMessageId(rawMime);

  if (!messageId) return false;
  const existing = m.getEmailByMessageId(messageId);

  if (!existing) return false;

  return existing.direction === "incoming" || Boolean(job.listAddress);
}

export async function processInboundJobs(m: MailboxContext, now: number) {
  const jobs = m.db
    .select()
    .from(pendingInbound)
    .where(lte(pendingInbound.nextAttemptAt, new Date(now)))
    .orderBy(asc(pendingInbound.nextAttemptAt), asc(pendingInbound.receivedAt))
    // MIME parsing can be memory-heavy; the next due row schedules a quick
    // follow-up, so one delivery per wake keeps peak memory bounded.
    .limit(INBOUND_ALARM_BATCH_SIZE)
    .all();

  for (const job of jobs) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one delivery at a time keeps MIME parsing's peak memory bounded
    await processInboundJob(m, job, now);
  }
}

export async function processInboundJob(
  m: MailboxContext,
  job: PendingInbound,
  now: number
) {
  const messageId = inboundMessageId(job.id);
  const existing = m.getEmail(messageId);

  if (existing) {
    // A stand-in for unreadable mail (storeStandIn) isn't answered on a
    // retry either: only a reading records a delivery's facts.
    await finishStoredInbound(
      m,
      job,
      existing,
      now,
      false,
      existing.deliveryJson ? "read" : null
    );

    return;
  }

  if (job.attempts > 0 && isPastRetryAge(job, now)) {
    // Earlier attempts ended without an outcome (the alarm was killed
    // mid-parse, say); this message is not parsed again.
    await storeUnparsedInbound(
      m,
      job,
      now,
      "Message processing did not finish within 24 hours"
    );

    return;
  }

  if (job.unfinishedAttempts >= MAX_UNFINISHED_INBOUND_ATTEMPTS) {
    // Processing it got the alarm killed every time: other mail goes first.
    await storeUnparsedInbound(
      m,
      job,
      now,
      `Message processing did not finish in ${MAX_UNFINISHED_INBOUND_ATTEMPTS} attempts`
    );

    return;
  }

  await recordInboundAttempt(m, job, now);

  try {
    const rawMime = await readInboundRawMime(m.env, job);

    if (isDuplicateDelivery(m, job, rawMime)) {
      m.db.delete(pendingInbound).where(eq(pendingInbound.id, job.id)).run();
      // Its original copy isn't kept (once archived, if it's to be), nor
      // what an earlier attempt's reading stored.
      await mailboxStorage.forgetObjects(m, [job.rawObjectKey]);
      await forgetParsedFiles(m, messageId);

      return;
    }

    const prepared = await prepareInboundEmail({
      env: m.env,
      mailboxId: m.state.id.name ?? "unknown-mailbox",
      job,
      rawMime,
      resolveParent: (inReplyTo, references) =>
        m.resolveParent(inReplyTo, references),
    });

    const { intel, delivery, signals, screening } = await inboundSenderSignals(
      m,
      prepared.email,
      prepared.linkDomains
    );

    const screeningJson: EmailScreening | null = screening.block
      ? { blocked: screening.block.workspace ? "workspace" : "mailbox" }
      : null;

    const email: NewEmail = {
      ...prepared.email,
      senderIntelJson: intel,
      deliveryJson: delivery,
      screeningJson,
    };

    // Blocked senders get no rules: they go to Spam whatever a rule says.
    const rules = screening.block
      ? null
      : mailboxRules.inboundRules(m, email, job.id);

    let classification: EmailAiClassification | null = null;

    // Blocked senders, and mail a rule sends to Spam, need no model.
    const skipAi =
      Boolean(screening.block) || rules?.placement?.type === "spam";

    try {
      if (!skipAi) {
        classification = await classifyInbound(
          m,
          rawMime,
          signals,
          !rules?.placement
        );
      }
    } catch (error) {
      if (!(error instanceof EmailAiClassificationError)) throw error;
      const aiAttempts = job.aiAttempts + 1;

      if (aiAttempts < MAILBOX_AI_MAX_ATTEMPTS) {
        m.db
          .update(pendingInbound)
          .set({
            // The model failed, not the delivery: the attempt recorded
            // before parsing is given back.
            attempts: job.attempts,
            unfinishedAttempts: job.unfinishedAttempts,
            aiAttempts,
            nextAttemptAt: new Date(now + retryDelay(aiAttempts)),
          })
          .where(eq(pendingInbound.id, job.id))
          .run();
        console.error(
          `Could not classify inbound delivery ${job.id}; retrying`,
          error
        );

        return;
      }

      console.error(
        `Could not classify inbound delivery ${job.id}; delivering to Inbox`,
        error
      );
    }

    // Who "Mark read" marks it read for; a failing rule action never
    // fails the delivery.
    const readers = rules?.markRead
      ? await mailboxRules.mailboxReaders(m).catch((error) => {
          console.error(`Rule could not mark ${job.id} read`, error);

          return [];
        })
      : [];

    const stored = insertClassifiedInboundEmail(
      m,
      email,
      screening,
      rules,
      classification,
      readers
    );

    if (!stored) {
      throw new Error("Parsed inbound email was not persisted");
    }

    await finishStoredInbound(m, job, stored, now, true, rawMime);
  } catch (error) {
    if (error instanceof UnprocessableInboundEmailError) {
      await storeStandIn(m, job, now, {
        reason: error.message,
        rawMimeR2Key: job.rawObjectKey,
        cause: error,
      });
      console.error(`Stored fallback for inbound delivery ${job.id}`, error);

      return;
    }

    if (isPastRetryAge(job, now)) {
      await storeStandIn(m, job, now, {
        reason: "Message processing remained unavailable for 24 hours",
        rawMimeR2Key:
          error instanceof MissingRawMimeError ? null : job.rawObjectKey,
        cause: error,
      });
      console.error(
        `Stored infrastructure fallback for inbound delivery ${job.id}`,
        error
      );

      return;
    }

    const attempts = job.attempts + 1;
    m.db
      .update(pendingInbound)
      .set({
        attempts,
        // This attempt ended with a failure, not a killed alarm.
        unfinishedAttempts: job.unfinishedAttempts,
        nextAttemptAt: new Date(now + retryDelay(attempts)),
      })
      .where(eq(pendingInbound.id, job.id))
      .run();
    console.error(`Could not ingest inbound delivery ${job.id}`, error);
  }
}

/**
 * Counts an attempt and backs the delivery off before it is parsed, and
 * makes that durable: when parsing gets the alarm killed (CPU or memory),
 * no catch runs, and the delivery must not stay first in line. The
 * attempt also counts as unfinished until a path with an outcome gives
 * that back (storing deletes the row; a failure restores the count).
 */
export async function recordInboundAttempt(
  m: MailboxContext,
  job: PendingInbound,
  now: number
) {
  const attempts = job.attempts + 1;
  const nextAttemptAt = now + retryDelay(attempts);
  m.db
    .update(pendingInbound)
    .set({
      attempts,
      unfinishedAttempts: job.unfinishedAttempts + 1,
      nextAttemptAt: new Date(nextAttemptAt),
    })
    .where(eq(pendingInbound.id, job.id))
    .run();
  // The retry's wake, in case this alarm never gets to schedule it.
  await m.scheduleAlarm(nextAttemptAt);
  m.noteAttemptAlarm(nextAttemptAt);
  await m.state.storage.sync();
}

/**
 * Stores an unreadable message in a delivery's place. Its only sender is
 * the envelope's, which is still screened: a blocked sender's goes to Spam
 * without a notification, so unparseable mail can't get past a block.
 */
export async function storeFallbackInbound(
  m: MailboxContext,
  job: PendingInbound,
  fallback: NewEmail
) {
  const block = await screenSender(
    m.env.DB,
    { from: null, envelopeFrom: job.envelopeFrom || null },
    m.db
  );

  return insertClassifiedInboundEmail(
    m,
    fallback,
    { block, trusted: false },
    null,
    null,
    []
  );
}

/**
 * Stores a delivery that is not parsed again as an unreadable message,
 * with a link to its raw MIME. The delivery is backed off first, so a
 * failure here (R2 or storage) waits its turn behind newer mail.
 */
export async function storeUnparsedInbound(
  m: MailboxContext,
  job: PendingInbound,
  now: number,
  reason: string
) {
  await recordInboundAttempt(m, job, now);

  try {
    // Without an answer from R2 the link is kept: a missing object only
    // makes the download fail.
    const raw = await m.env.MAIL_STORAGE.head(job.rawObjectKey).then(
      (object) => object !== null,
      () => true
    );

    await storeStandIn(m, job, now, {
      reason,
      rawMimeR2Key: raw ? job.rawObjectKey : null,
    });
    console.error(`Stored fallback for unparsed inbound delivery ${job.id}`);
  } catch (error) {
    console.error(`Could not store unparsed inbound delivery ${job.id}`, error);
  }
}

/**
 * The one way a delivery that can't be read is stored: an unreadable
 * message in its place (`storeFallbackInbound`), linking its raw MIME when
 * there is one. What attempts that read it stored (its HTML body and
 * attachments) goes, as the stand-in keeps neither.
 */
async function storeStandIn(
  m: MailboxContext,
  job: PendingInbound,
  now: number,
  input: { reason: string; rawMimeR2Key: string | null; cause?: unknown }
) {
  const stored = await storeFallbackInbound(
    m,
    job,
    prepareUnprocessableInboundEmail({
      job,
      reason: input.reason,
      rawMimeR2Key: input.rawMimeR2Key,
    })
  );

  if (!stored) {
    throw new Error(
      `The stand-in for inbound delivery ${job.id} was not stored`,
      {
        cause: input.cause,
      }
    );
  }

  await finishStoredInbound(m, job, stored, now, true, null);
  await forgetParsedFiles(m, stored.id);
}

/**
 * Queues the files a reading of message `emailId` stored (its HTML body and
 * attachments, under its own prefix) for deletion; the queue keeps any a
 * stored message still uses.
 */
async function forgetParsedFiles(m: MailboxContext, emailId: string) {
  const prefix = messagePrefix(m.state.id.name ?? "", emailId);
  const listed = await m.env.MAIL_STORAGE.list({ prefix, limit: 1000 });

  await mailboxStorage.forgetObjects(
    m,
    listed.objects.map((object) => object.key)
  );
}
