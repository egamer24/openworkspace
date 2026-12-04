import {
  backupObject,
  createDb,
  restoredReaderIds,
} from "@open-workspace/core/module";
import type {
  BackupSnapshot,
  Database,
  ModuleBackup,
} from "@open-workspace/core/module";
import { and, asc, eq, gt } from "drizzle-orm";
import { z } from "zod";

import {
  transportStates,
  deliveryStatuses,
  MAX_COMPOSER_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENT_COUNT,
} from "../../shared/mail";
import type { MailboxState } from "../../shared/mail";
import {
  importPlacements,
  MAX_IMPORT_MESSAGE_BYTES,
} from "../../shared/mail-import";
import { IMPORT_MAIL_SCOPE } from "../../shared/permissions";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxes } from "../db/schema";
import {
  importCopyKey,
  importedEmailId,
  importedConversationId,
  importRawMessage,
} from "../mail/import";
import { prepareOutboundDelivery } from "../mail/outbound-delivery";
import { messagePrefix } from "../mail/storage-keys";
import { mailboxStub } from "../mailbox";
import type { StoredAttachment } from "../mailbox/model";
import type { Email } from "../mailbox/schema";
import { serializeEml } from "./eml";
import {
  backupFileParts,
  linkedAttachment,
  restoreFileParts,
  stageBackupPart,
} from "./file-parts";
import type { BackupFile } from "./file-parts";
import {
  mailboxAt,
  mailboxPieces,
  writeMailboxDrafts,
  pieceScopes,
  userRef,
  userRefs,
  restorePiece,
  WORKSPACE_FOLDER,
  workspacePieces,
  writePieces,
} from "./settings-backup";

/**
 * Mail's part of a backup snapshot: a folder per address that keeps mail,
 * with one line per message, and each message's `.eml` object stored once,
 * then the address's settings and drafts (settings-backup.ts).
 * The mailbox keeps each stored message's hash, so later snapshots write
 * its line from the mailbox's rows alone, and read and store only new mail.
 */

/** Rows a batch lists; those with a stored hash cost nothing more. */
const BATCH_ROWS = 5000;

/** New messages a batch reads and stores, about 3 subrequests each. */
const BATCH_NEW = 100;

/**
 * Addresses a batch goes through at most, about 7 subrequests each (its
 * mail, settings and drafts), so a workspace with many small or empty
 * mailboxes still takes few batches, and a batch stays near the ~300
 * subrequests core's job allows one (MAX_BATCHES).
 */
const BATCH_MAILBOXES = 10;

const EML = { extension: "eml", contentType: "message/rfc822" };

/** The mail index row written to each snapshot and read by the restore route. */
const mailBackupLine = z.object({
  attachments: z
    .array(linkedAttachment)
    .max(MAX_COMPOSER_ATTACHMENT_COUNT)
    .refine(
      (files) =>
        files.reduce((n, f) => n + f.file.size, 0) <=
        MAX_COMPOSER_ATTACHMENT_BYTES
    )
    .optional(),
  id: z.string().min(1).max(200),
  object: z.string(),
  subject: z.string(),
  placement: z.enum(importPlacements),
  folder: z.string().trim().min(1).max(80).nullable(),
  readers: z.array(userRef),
  transport: z.object({
    transportState: z.enum(transportStates),
    transportError: z.string().nullable(),
    deliveryStatusJson: z.array(
      z.object({
        recipient: z.string(),
        status: z.enum(deliveryStatuses),
        eventId: z.string(),
        eventAt: z.number(),
        smtpCode: z.string().nullable(),
        detail: z.string().nullable(),
      })
    ),
  }),
  thread: z.string().min(1).max(200),
  direction: z.enum(["incoming", "outgoing"]),
  envelopeTo: z.string().optional(),
  listId: z.string().optional(),
  listPostAddress: z.string().optional(),
  received_at: z.iso.datetime(),
});

type MailBackupLine = z.infer<typeof mailBackupLine>;

/** Sent is a message direction. The custom folder belongs to the conversation in every state. */
function backupPlacement(
  state: MailboxState,
  direction: "incoming" | "outgoing"
) {
  if (state !== "active") return state;

  return direction === "outgoing" ? "sent" : "inbox";
}

/**
 * A message's `.eml`, and whether it is final: its hash may then stand for
 * it in every later snapshot. One rebuilt without its attachments, or sent
 * mail before Email Sending gave it its Message-ID (unless its send failed
 * for good), isn't: the next snapshot builds it again.
 */
type MessageBytes = { bytes: Uint8Array<ArrayBuffer>; final: boolean };

async function sentMessageBytes(
  env: Env,
  email: Email,
  error: (message: string) => void
) {
  let delivery: Awaited<ReturnType<typeof prepareOutboundDelivery>>;
  let complete = true;

  try {
    delivery = await prepareOutboundDelivery(env, email);
  } catch (cause) {
    // A missing attachment must not cost the backup the message itself.
    error(
      `${email.id}: ${cause instanceof Error ? cause.message : String(cause)}; kept without attachments`
    );
    complete = false;
    delivery = await prepareOutboundDelivery(env, {
      ...email,
      attachmentsJson: [],
    });
  }

  const bytes = serializeEml({
    id: email.id,
    from: email.fromJson,
    to: email.toJson,
    cc: email.ccJson,
    bcc: email.bccJson,
    replyTo: email.replyToJson,
    subject: email.subject,
    date: email.timelineAt,
    messageId: email.messageIdHeader,
    inReplyTo: email.inReplyToJson,
    references: email.referencesJson,
    text: delivery.text,
    html: delivery.html,
    attachments: (delivery.attachments ?? []).map((attachment) => ({
      ...attachment,
      // SAFETY: prepareOutboundDelivery reads each attachment with R2's
      // arrayBuffer(); EmailAttachment's type only allows more.
      content: attachment.content as ArrayBuffer,
    })),
  });

  return {
    bytes,
    // Failed mail can be cached until the next delivery attempt.
    final:
      complete &&
      (email.direction !== "outgoing" ||
        Boolean(email.messageIdHeader) ||
        email.transportState === "failed"),
  } satisfies MessageBytes;
}

async function messageBytes(
  env: Env,
  stub: ReturnType<typeof mailboxStub>,
  id: string,
  rawMimeR2Key: string | null,
  error: (message: string) => void
) {
  if (rawMimeR2Key) {
    const object = await env.MAIL_STORAGE.get(rawMimeR2Key);

    if (object) {
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        final: true,
      } satisfies MessageBytes;
    }

    error(`${id}: raw message is missing, rebuilt from its fields`);
  }

  const email = await stub.getEmail(id);

  if (!email) return null;
  const message = await sentMessageBytes(env, email, error);

  // If an archived original was missing, look for it again next snapshot.
  return rawMimeR2Key ? { ...message, final: false } : message;
}

/** The next address after `afterId` that keeps mail (a mailing list keeps none). */
async function nextMailbox(db: Database, afterId: string | null) {
  const [row] = await db
    .select({ id: mailboxes.id, address: mailboxAddressSql })
    .from(mailboxes)
    .where(
      and(
        eq(mailboxes.delivery, "inbox"),
        afterId ? gt(mailboxes.id, afterId) : undefined
      )
    )
    .orderBy(asc(mailboxes.id))
    .limit(1);

  return row ?? null;
}

const cursorSchema = z.union([
  z.object({ workspace: z.literal(true), skip: z.number() }),
  z.object({
    mailbox: z.string(),
    address: z.string(),
    after: z.string().nullable(),
    /** Set once its mail is written: the next of its settings pieces. */
    settings: z.number().optional(),
    drafts: z
      .object({ userId: z.string(), id: z.string() })
      .nullable()
      .optional(),
  }),
]);

/**
 * One batch: pages of mailboxes' messages, each followed by its settings
 * and drafts (settings-backup.ts), from the cursor's mailbox on, until it
 * has listed BATCH_ROWS rows, stored BATCH_NEW new objects or gone through
 * BATCH_MAILBOXES addresses; after the last address, the workspace's
 * settings.
 */
async function exportMail(env: Env, snapshot: BackupSnapshot) {
  const db = createDb(env.DB);
  let refs: ReturnType<typeof userRefs> | undefined;

  const position = snapshot.cursor
    ? cursorSchema.parse(JSON.parse(snapshot.cursor))
    : null;

  if (position && "workspace" in position) {
    const { next } = await writePieces(
      snapshot,
      WORKSPACE_FOLDER,
      await workspacePieces(env),
      position.skip,
      BATCH_NEW
    );

    return next === null
      ? null
      : JSON.stringify({ workspace: true, skip: next });
  }

  let mailbox = position
    ? { id: position.mailbox, address: position.address }
    : await nextMailbox(db, null);

  let after = position?.after ?? null;
  let settings = position?.settings;
  let draftsAfter = position?.drafts;
  let rowsLeft = BATCH_ROWS;
  let newLeft = BATCH_NEW;

  for (
    let visited = 0;
    mailbox && visited < BATCH_MAILBOXES && rowsLeft > 0 && newLeft > 0;
    visited += 1
  ) {
    if (settings === undefined && draftsAfter === undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one mailbox after another, within the batch's budget
      const page = await messagePage(
        env,
        snapshot,
        mailbox,
        after,
        {
          rows: rowsLeft,
          new: newLeft,
        },
        (refs ??= userRefs(db))
      );

      rowsLeft -= page.rows;
      newLeft -= page.new;

      if (page.last) {
        return JSON.stringify({
          mailbox: mailbox.id,
          address: mailbox.address,
          after: page.last,
        });
      }

      settings = 0;
    }

    if (settings !== undefined) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const pieces = await mailboxPieces(
        env,
        mailbox.id,
        (refs ??= userRefs(db))
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const written = await writePieces(
        snapshot,
        mailbox.address,
        pieces,
        settings,
        newLeft
      );

      newLeft -= written.stored;

      if (written.next !== null) {
        return JSON.stringify({
          mailbox: mailbox.id,
          address: mailbox.address,
          after: null,
          settings: written.next,
        });
      }
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- resume this mailbox before visiting the next
    const drafts = await writeMailboxDrafts(
      env,
      snapshot,
      mailbox,
      (refs ??= userRefs(db)),
      draftsAfter ?? null,
      newLeft,
      BATCH_NEW
    );

    newLeft -= drafts.stored;

    if (drafts.more) {
      return JSON.stringify({
        mailbox: mailbox.id,
        address: mailbox.address,
        after: null,
        drafts: drafts.last,
      });
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    mailbox = await nextMailbox(db, mailbox.id);
    after = null;
    settings = undefined;
    draftsAfter = undefined;
  }

  if (!mailbox) return JSON.stringify({ workspace: true, skip: 0 });

  return JSON.stringify({
    mailbox: mailbox.id,
    address: mailbox.address,
    after,
    settings,
  });
}

/**
 * One page of a mailbox's messages from `after`, within the batch's budget:
 * what it listed and stored, and the last message when more follow.
 */
async function messagePage(
  env: Env,
  snapshot: BackupSnapshot,
  mailbox: { id: string; address: string },
  after: string | null,
  budget: { rows: number; new: number },
  refs: ReturnType<typeof userRefs>
) {
  const stub = mailboxStub(env, mailbox.id);

  const [{ rows, more, cost }, ref] = await Promise.all([
    stub.listBackupEmails(after, budget.rows, budget.new),
    refs,
  ]);

  const stored: Parameters<typeof stub.setBackupHashes>[0] = [];
  const lines: MailBackupLine[] = [];

  for (const row of rows) {
    let sha256 = row.backupSha256;
    let { attachments } = row;

    if (row.pending) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one message in memory at a time; a message may be 25 MiB
        const message = await messageBytes(
          env,
          stub,
          row.id,
          row.pending.rawMimeR2Key,
          snapshot.error
        );

        if (!message) continue;
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        const object = await backupObject(message.bytes);
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        await snapshot.putObject(object, EML);
        ({ sha256 } = object);

        attachments = [];
        const files: Record<string, BackupFile> = {};
        let complete = message.final;

        for (const attachment of row.pending.linked) {
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one attachment at a time per Worker
            const file = await backupFileParts(
              env.MAIL_STORAGE,
              attachment.r2Key,
              snapshot
            );

            files[attachment.id] = file;
            attachments.push({
              downloadTokenHash: attachment.downloadTokenHash,
              filename: attachment.filename,
              contentType: attachment.contentType,
              file,
            });
          } catch (cause) {
            complete = false;
            snapshot.error(
              `${row.id} ${attachment.filename}: ${String(cause)}; kept message without this file`
            );
          }
        }

        if (complete) {
          stored.push({
            id: row.id,
            source: row.pending.source,
            sha256,
            files: attachments.length ? files : undefined,
          });
        }
      } catch (cause) {
        // Left out of this snapshot; the next one tries again.
        snapshot.error(
          `${mailbox.address} ${row.id}: ${cause instanceof Error ? cause.message : String(cause)}`
        );
        continue;
      }
    }

    lines.push({
      id: row.id,
      object: `${sha256}.${EML.extension}`,
      attachments: attachments.length ? attachments : undefined,
      placement: backupPlacement(row.mailboxState, row.direction),
      folder: row.folderName,
      readers: row.readers.map(ref),
      transport: {
        transportState: row.transportState,
        transportError: row.transportError,
        deliveryStatusJson: row.deliveryStatusJson,
      },
      thread: row.conversationId,
      direction: row.direction,
      envelopeTo: row.envelopeTo ?? undefined,
      listId: row.listId ?? undefined,
      listPostAddress: row.listPostAddress ?? undefined,
      received_at: row.timelineAt.toISOString(),
      subject: row.subject,
    });
  }

  // After the objects, so a hash the mailbox holds always names one.
  if (stored.length) await stub.setBackupHashes(stored);
  snapshot.writeLines(mailbox.address, lines);

  return {
    rows: rows.length,
    new: cost,
    last: more ? (rows.at(-1)?.id ?? null) : null,
  };
}

/**
 * Core's `mailboxSaved` hook: an address that no longer keeps mail (now an
 * alias, a forward or a list) is left out of snapshots, so the hashes its
 * mailbox holds are forgotten; if it keeps mail again, its messages are
 * stored again instead of naming objects the sweep may have deleted.
 */
export async function forgetBackupHashes(env: Env, mailboxId: string) {
  const [row] = await createDb(env.DB)
    .select({ delivery: mailboxes.delivery })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId))
    .limit(1);

  if (row && row.delivery !== "inbox") {
    await mailboxStub(env, mailboxId).clearBackupHashes();
  }
}

export const mailBackup: ModuleBackup = {
  export: exportMail,
  /** A message goes in as `import` puts one into any mailbox; a piece as its routes write it. */
  restoreScopes: (item) => pieceScopes(item) ?? [IMPORT_MAIL_SCOPE],
  /** Adds a message to the mailbox at its folder's address, unless it is there. */
  async restore(c, item) {
    const part = await stageBackupPart(
      c.env.MAIL_STORAGE,
      c.get("user").id,
      item
    );

    if (part) return part;
    const piece = await restorePiece(c, item);

    if (piece) return piece;
    const { folder, line } = item;
    const parsed = mailBackupLine.safeParse(line);

    if (!parsed.success || !item.object) {
      return { status: "skipped", reason: "not a message line" };
    }

    const message = parsed.data;
    const mailbox = await mailboxAt(c.env, folder);

    if (!mailbox) return { status: "skipped", reason: `no mailbox ${folder}` };

    // Parsing a message needs all of it, and none is larger than mail
    // delivers; a bigger object would only exhaust the Worker's memory.
    if (item.object.size > MAX_IMPORT_MESSAGE_BYTES) {
      return { status: "skipped", reason: "message too large" };
    }

    const object = new Uint8Array(
      await new Response(item.object.body).arrayBuffer()
    );

    const files: StoredAttachment[] = [];
    const importKey = `backup:${message.id}`;
    const thread = `backup:${message.thread}`;
    const stub = mailboxStub(c.env, mailbox.id);
    const keys: string[] = [];

    try {
      if (message.attachments?.length) {
        const restoredId = await importedEmailId(importKey);

        if (
          await stub.findImported(
            restoredId,
            { emailId: message.id, conversationId: message.thread },
            await importedConversationId(thread),
            importCopyKey(object, message.direction)
          )
        ) {
          return { status: "exists" };
        }

        for (const [index, attachment] of message.attachments.entries()) {
          const id = `att_${restoredId}_linked_${index}`;
          // Concurrent restores of different snapshots must never overwrite the winner's file.
          const r2Key = `${messagePrefix(mailbox.id, restoredId)}attachments/${id}_${crypto.randomUUID()}`;
          keys.push(r2Key);
          // oxlint-disable-next-line eslint/no-await-in-loop -- stream one attachment before opening the next
          await restoreFileParts(
            c.env.MAIL_STORAGE,
            c.get("user").id,
            r2Key,
            attachment.file,
            { httpMetadata: { contentType: attachment.contentType } }
          );
          files.push({
            id,
            r2Key,
            filename: attachment.filename,
            contentType: attachment.contentType,
            size: attachment.file.size,
            disposition: "attachment",
            delivery: "download_link",
            contentId: null,
            // The hash identifies the old URL in the saved MIME. A restored
            // file gets a usable link only when someone sends the message again.
            downloadExpiresAt: null,
            downloadTokenHash: attachment.downloadTokenHash,
          });
        }
      }

      const result = await importRawMessage({
        env: c.env,
        mailbox,
        raw: object,
        importKey,
        linkedFiles: files,
        receivedAt: Date.parse(message.received_at),
        placement: message.placement,
        folderName: message.folder,
        seenBy: await restoredReaderIds(c.env.DB, message.readers),
        thread,
        direction: message.direction,
        original: {
          emailId: message.id,
          conversationId: message.thread,
          envelopeTo: message.envelopeTo ?? null,
          listId: message.listId ?? null,
          listPostAddress: message.listPostAddress ?? null,
          ...message.transport,
        },
      });

      if (result.status === "imported") keys.length = 0;

      if (result.status === "unprocessable") {
        return { status: "skipped", reason: result.reason };
      }

      return { status: result.status === "duplicate" ? "exists" : "restored" };
    } finally {
      if (keys.length) await stub.forgetDraftFiles(keys);
    }
  },
};
