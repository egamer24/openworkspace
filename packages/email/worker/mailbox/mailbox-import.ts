/** Imported mail: stored as history, placed as the importer says, announced once per batch. */
import { createId, normalizeMailboxAddress } from "@open-workspace/core/module";
import { and, desc, eq, or } from "drizzle-orm";

import {
  inboundMessageId,
  MissingRawMimeError,
  prepareInboundEmail,
  rawMessageId,
  UnprocessableInboundEmailError,
} from "../mail/inbound";
import { sentQuote } from "../mail/quote-parser";
import { storeEmail } from "./email-index";
import { mergedPlacement, requestedPlacement } from "./import-placement";
import * as mailboxFolders from "./mailbox-folders";
import { forgetObjects } from "./mailbox-storage";
import {
  hasPendingOfficePreviews,
  prepareOfficePreviews,
} from "./office-preview-jobs";
import { fileConversations } from "./placement";
import { restoredThread, rememberRestoredThread } from "./restore-thread";
import { conversations, emailReadStates, emails, folders } from "./schema";
import type { NewEmail } from "./schema";
import type {
  ImportMessageInput,
  ImportOriginal,
  ImportMessageResult,
  MailboxContext,
} from "./support";
import {
  ALARM_WAKE_DELAY_MS,
  IMPORTED_FOLDERS_KEY,
  IMPORT_ANNOUNCE_DELAY_MS,
  IMPORT_PENDING_KEY,
  headerDate,
} from "./support";

export type ImportCopyKey = {
  messageId: string;
  direction: "incoming" | "outgoing";
};

function sameMessage(copy: ImportCopyKey) {
  return and(
    eq(emails.messageIdHeader, copy.messageId),
    eq(emails.direction, copy.direction)
  );
}

/** Prefer the source ID, then the backup's original ID, then a copy from another source. */
export function findImported(
  m: MailboxContext,
  emailId: string,
  original: Pick<ImportOriginal, "emailId" | "conversationId"> | null,
  conversationId: string | null,
  copy?: ImportCopyKey | null
) {
  const sourceId = eq(emails.id, emailId);
  const originalId = original && eq(emails.id, original.emailId);

  const existing = m.db
    .select({ id: emails.id, conversationId: emails.conversationId })
    .from(emails)
    .where(
      or(
        sourceId,
        originalId ?? undefined,
        copy ? sameMessage(copy) : undefined
      )
    )
    .orderBy(desc(sourceId), ...(originalId ? [desc(originalId)] : []))
    .limit(1)
    .get();

  if (existing && original && conversationId) {
    rememberRestoredThread(
      m,
      original.conversationId,
      conversationId,
      existing.conversationId
    );
  }

  return existing ?? null;
}

/**
 * Stores one existing message (raw MIME already in R2) as delivery would,
 * with its place, read state, date and thread given by the importer. No
 * AI, sender checks, webhooks or push: imported mail is history. The
 * conversation and search index are kept as for any message; counts,
 * realtime and JMAP state are announced once for the batch
 * (`finishImport`, or the alarm when the importer never says it finished).
 * Idempotent by `importId` and by Message-ID.
 */
export async function importMessage(
  m: MailboxContext,
  input: ImportMessageInput
) {
  const id = inboundMessageId(input.importId);

  const known = findImported(m, id, input.original, input.conversationId);

  if (known) {
    return {
      status: "duplicate",
      id: known.id,
      conversationId: known.conversationId,
    } satisfies ImportMessageResult;
  }

  const object = await m.env.MAIL_STORAGE.get(input.rawObjectKey);

  if (!object) throw new MissingRawMimeError();
  const rawMime = await object.arrayBuffer();
  const messageIdHeader = rawMessageId(rawMime);

  const receivedAt = new Date(
    input.receivedAt ?? headerDate(rawMime) ?? Date.now()
  );

  let parsed: NewEmail;

  try {
    parsed = (
      await prepareInboundEmail({
        env: m.env,
        mailboxId: m.state.id.name ?? "unknown-mailbox",
        job: {
          id: input.importId,
          rawObjectKey: input.rawObjectKey,
          envelopeFrom: "",
          envelopeTo: input.mailboxAddress,
          listAddress: null,
          receivedAt,
        },
        rawMime,
        fallbackConversationId: input.conversationId,
        resolveParent: (inReplyTo, references) =>
          m.resolveParent(inReplyTo, references),
      })
    ).email;
  } catch (error) {
    if (!(error instanceof UnprocessableInboundEmailError)) throw error;
    await forgetObjects(m, [input.rawObjectKey]);

    return {
      status: "unprocessable",
      reason: error.message,
    } satisfies ImportMessageResult;
  }

  const sender = parsed.fromJson[0];

  const fromAddress = sender && normalizeMailboxAddress(sender.address);

  const fromMailbox =
    fromAddress &&
    (fromAddress === normalizeMailboxAddress(input.mailboxAddress) ||
      input.aliases.some(
        (address) => normalizeMailboxAddress(address) === fromAddress
      ));

  const direction =
    input.direction ??
    (input.placement === "sent" || fromMailbox ? "outgoing" : "incoming");

  // The same message from another source (IMAP after Takeout) is a copy;
  // mail sent to yourself is two, the sent one and the received one, as
  // delivery keeps them.
  const copy = messageIdHeader
    ? m.db
        .select({ id: emails.id, conversationId: emails.conversationId })
        .from(emails)
        .where(sameMessage({ messageId: messageIdHeader, direction }))
        .limit(1)
        .get()
    : undefined;

  // A skipped or duplicate import doesn't own these objects. The deletion
  // queue keeps any key that a concurrent import has already committed.
  const discardParsed = () =>
    forgetObjects(m, [
      input.rawObjectKey,
      ...(parsed.bodyHtmlR2Key ? [parsed.bodyHtmlR2Key] : []),
      ...(parsed.attachmentsJson ?? []).map((attachment) => attachment.r2Key),
    ]);

  if (copy) {
    if (input.original && input.conversationId) {
      rememberRestoredThread(
        m,
        input.original.conversationId,
        input.conversationId,
        copy.conversationId
      );
    }

    await discardParsed();

    return {
      status: "duplicate",
      id: copy.id,
      conversationId: copy.conversationId,
    } satisfies ImportMessageResult;
  }

  // A snapshot preserves its recorded grouping, including on a fresh mailbox.
  const restoredConversation =
    input.original &&
    (restoredThread(m, input.original.conversationId) ?? input.conversationId);

  const imported: NewEmail = {
    ...parsed,
    attachmentsJson: [
      ...(parsed.attachmentsJson ?? []),
      ...(input.linkedFiles ?? []),
    ],
    conversationId: restoredConversation ?? parsed.conversationId,
    direction,
    envelopeFrom: null,
    // Only a mailbox snapshot knows the SMTP recipient, including a Bcc alias.
    envelopeTo: input.original?.envelopeTo ?? null,
  };

  // Mail imported from another system has no local authentication verdict:
  // headers in the uploaded file claiming Cloudflare checked it are the
  // uploader's to write. Only this workspace's own snapshot keeps its own.
  if (direction === "outgoing" || !input.original) {
    imported.authenticationResultsJson = null;
  }

  // A sent message's quote is kept without the `>` it went out with.
  if (direction === "outgoing") {
    imported.quotedText = parsed.quotedText && sentQuote(parsed.quotedText);
    imported.listUnsubscribeJson = null;
  }

  // A migration imports historical mail. A snapshot also records the result
  // of the original send, including unconfirmed attempts awaiting a manual retry.
  if (input.original) {
    // Workspace list delivery is recorded by the router, outside the raw MIME.
    imported.listId = input.original.listId;
    imported.listPostAddress = input.original.listPostAddress;
    imported.transportState = input.original.transportState;
    imported.transportError = input.original.transportError;
    imported.deliveryStatusJson = input.original.deliveryStatusJson;
  } else if (direction === "outgoing") {
    imported.transportState = "submitted";
  }

  const email = prepareOfficePreviews(imported);

  const stored = m.db.transaction((tx) => {
    const before =
      tx
        .select({
          mailboxState: conversations.mailboxState,
          folderId: conversations.folderId,
          hasIncoming: conversations.hasIncoming,
        })
        .from(conversations)
        .where(eq(conversations.id, email.conversationId))
        .all()[0] ?? null;

    let folderId: string | null = null;
    let folderSkipped: "limit" | "invalid" | null = null;

    const keepPlacement =
      before?.hasIncoming && email.conversationId !== input.conversationId;

    // A newly restored conversation remembers its folder even while archived,
    // trashed or only in Sent. Existing conversations keep their current folder.
    const restoreHiddenFolder =
      input.original && !before && input.placement !== "inbox";

    if (
      input.folderName &&
      !(input.original && keepPlacement) &&
      (input.placement === "inbox" || restoreHiddenFolder)
    ) {
      // The settings line restores folder positions after the messages.
      const folder = importFolder(
        m,
        input.folderName,
        input.original ? "end" : "after-inbox"
      );

      if ("id" in folder) folderId = folder.id;
      else if (input.original) {
        // Leave the message retryable until it can be filed as recorded.
        return {
          status: "unprocessable",
          reason: importFolderError(input.folderName, folder.skipped),
        } as const;
      } else folderSkipped = folder.skipped;
    }

    if (!storeEmail(tx, m.state.storage.sql, email)) return null;

    if (restoreHiddenFolder && folderId) {
      fileConversations(m.state.storage.sql, [email.conversationId], {
        folderId,
      });
    }

    // Imported messages that share the importer's thread settle where
    // its conversation goes; one joining a conversation that was here
    // already (by its headers, or a restore's own) leaves it in place,
    // unless that holds only sent mail, which asked for no place.
    const placement = keepPlacement
      ? before
      : mergedPlacement(
          // Sent mail alone asked for no place unless it was put somewhere
          // (Trash, Spam, Archive, a folder): the next message's decides.
          before &&
            (before.hasIncoming ||
              before.mailboxState !== "active" ||
              before.folderId)
            ? before
            : null,
          requestedPlacement(input.placement, folderId)
        );

    if (placement) {
      fileConversations(
        m.state.storage.sql,
        [email.conversationId],
        placement,
        { stored: true }
      );
    }

    // Snapshots record who viewed sent mail too. A migration's seen flag
    // only describes received mail; it cannot identify viewers of sent mail.
    if (direction === "incoming" || input.original) {
      for (const userId of new Set(input.seenBy)) {
        tx.insert(emailReadStates)
          .values({ userId, emailId: email.id, readAt: receivedAt })
          .onConflictDoNothing()
          .run();
      }
    }

    return { status: "imported", folderSkipped } as const;
  });

  if (stored?.status === "unprocessable") {
    await discardParsed();

    return stored;
  }

  if (!stored) {
    const existing = m.getEmail(id);

    return {
      status: "duplicate",
      id,
      conversationId: existing?.conversationId ?? email.conversationId,
    } satisfies ImportMessageResult;
  }

  m.forgetParticipants();
  m.state.storage.kv.put(IMPORT_PENDING_KEY, true);
  await m.scheduleAlarm(
    Date.now() +
      (hasPendingOfficePreviews(email)
        ? ALARM_WAKE_DELAY_MS
        : IMPORT_ANNOUNCE_DELAY_MS)
  );

  return {
    status: "imported",
    id,
    conversationId: email.conversationId,
    folderSkipped: stored.folderSkipped,
  } satisfies ImportMessageResult;
}

export function importFolderError(name: string, reason: "limit" | "invalid") {
  return reason === "limit" ? "folders limit" : `invalid folder name: ${name}`;
}

type ImportFolder = { id: string } | { skipped: "limit" | "invalid" };

/**
 * The custom folder with this name (any case), created when missing (placed
 * as `insertFolder` places it); why not, when it cannot be.
 */
export function importFolder(
  m: MailboxContext,
  name: string,
  place?: "after-inbox" | "end"
) {
  const trimmed = name.trim();

  const exact = m.db
    .select({ id: folders.id })
    .from(folders)
    .where(eq(folders.name, trimmed))
    .get();

  if (exact) return exact;

  // SQLite's built-in NOCASE only folds ASCII. Preserve Unicode matching on a miss.
  const normalized = trimmed.toLocaleLowerCase("en-US");

  const existing = m.db
    .select({ id: folders.id, name: folders.name })
    .from(folders)
    .all()
    .find((folder) => folder.name.toLocaleLowerCase("en-US") === normalized);

  if (existing) return { id: existing.id };

  const created = mailboxFolders.insertFolder(m, createId("fld"), name, {
    place,
  });

  if (created.status === "ok") {
    // Placed by an import, not by a person: a restored settings line may
    // still put it where it was (restoreSettings).
    m.state.storage.kv.put(IMPORTED_FOLDERS_KEY, [
      ...(m.state.storage.kv.get<string[]>(IMPORTED_FOLDERS_KEY) ?? []),
      created.folder.id,
    ]);

    const placed: ImportFolder = { id: created.folder.id };

    return placed;
  }

  // A system folder's name ("Sent", "Archive") is no custom folder.
  const skipped: ImportFolder = {
    skipped: created.status === "limit" ? "limit" : "invalid",
  };

  return skipped;
}

/**
 * Announces what imports stored since the last time: writes the inbox
 * counts to D1 once, bumps the JMAP state, and tells open apps to refresh.
 * Push subscribers are not told; imported mail is not new mail.
 */
export async function finishImport(m: MailboxContext) {
  if (m.state.storage.kv.get<boolean>(IMPORT_PENDING_KEY)) {
    m.state.storage.kv.delete(IMPORT_PENDING_KEY);
    await m.announce({ push: false });
  }

  return { version: m.version() };
}
