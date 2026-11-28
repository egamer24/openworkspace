/** The mailbox's part of backups: its messages' hashes, its settings and drafts, and restoring them. */
import {
  and,
  asc,
  eq,
  gt,
  isNotNull,
  isNull,
  getTableColumns,
  or,
  sql,
} from "drizzle-orm";

import type { BackupFile } from "../backups/file-parts";
import { PART_BYTES } from "../backups/file-parts";
import * as autoReplies from "./mailbox-auto-reply";
import * as mailboxDrafts from "./mailbox-drafts";
import * as mailboxImport from "./mailbox-import";
import {
  autoReplyLog,
  autoReplySettings,
  conversations,
  drafts,
  emailReadStates,
  emails,
  folders,
  systemFolderOrder,
  mailboxAiConfiguration,
  mailRules,
  senders,
} from "./schema";
import type { Email } from "./schema";
import type {
  DraftInput,
  MailboxBackupSettings,
  MailboxContext,
} from "./support";
import { IMPORTED_FOLDERS_KEY, MAX_RULES } from "./support";

// A retry can replace the archived MIME, assign a Message-ID, or renew links
// even when delivery fails again. Read-state and folder changes leave the MIME alone.
function backupSource(
  email: Pick<
    Email,
    "rawMimeR2Key" | "messageIdHeader" | "transportState" | "attachmentsJson"
  >
) {
  return JSON.stringify([
    email.rawMimeR2Key,
    email.messageIdHeader,
    email.transportState,
    email.attachmentsJson.flatMap((file) =>
      file.delivery === "download_link" ? [file.downloadTokenHash] : []
    ),
  ]);
}

/**
 * A page of messages in id order for a backup snapshot: up to `limit`
 * rows with their place, read state and stored hash, within the new-object
 * budget. Keep bodies out of this RPC: even a single page can exceed 32 MiB.
 */
export function listBackupEmails(
  m: MailboxContext,
  afterId: string | null,
  limit: number,
  newLimit: number
) {
  const readers = m.db
    .select({ ids: sql<string>`json_group_array(${emailReadStates.userId})` })
    .from(emailReadStates)
    .where(eq(emailReadStates.emailId, emails.id));

  const page = m.db
    .select({
      id: emails.id,
      conversationId: emails.conversationId,
      direction: emails.direction,
      envelopeTo: emails.envelopeTo,
      listId: emails.listId,
      listPostAddress: emails.listPostAddress,
      transportState: emails.transportState,
      transportError: emails.transportError,
      deliveryStatusJson: emails.deliveryStatusJson,
      subject: emails.subject,
      timelineAt: emails.timelineAt,
      backupSha256: emails.backupSha256,
      rawMimeR2Key: emails.rawMimeR2Key,
      messageIdHeader: emails.messageIdHeader,
      linked:
        sql<string>`case when instr(${emails.attachmentsJson}, '"download_link"') then ${emails.attachmentsJson} else '[]' end`.mapWith(
          {
            mapFromDriverValue(value: string) {
              const files: Email["attachmentsJson"] = JSON.parse(value);

              return files.filter((file) => file.delivery === "download_link");
            },
          }
        ),
      mailboxState: conversations.mailboxState,
      folderName: folders.name,
      readers: sql<string>`(${readers})`.mapWith((json: string) => {
        const ids: string[] = JSON.parse(json);

        return ids;
      }),
    })
    .from(emails)
    .innerJoin(conversations, eq(conversations.id, emails.conversationId))
    .leftJoin(folders, eq(folders.id, conversations.folderId))
    .where(afterId ? gt(emails.id, afterId) : undefined)
    .orderBy(asc(emails.id))
    .limit(limit + 1)
    .all();

  let more = page.length > limit;
  const rows = [];
  let cost = 0;

  for (const { linked, rawMimeR2Key, messageIdHeader, ...row } of page.slice(
    0,
    limit
  )) {
    const backupSha256 = linked.every((file) => file.backupFile)
      ? row.backupSha256
      : null;

    const weight = backupSha256
      ? 0
      : 1 +
        linked.reduce((n, file) => n + Math.ceil(file.size / PART_BYTES), 0);

    if (rows.length && cost + weight > newLimit) {
      more = true;
      break;
    }

    cost += weight;
    rows.push({
      ...row,
      backupSha256,
      pending: backupSha256
        ? null
        : {
            rawMimeR2Key,
            source: backupSource({
              rawMimeR2Key,
              messageIdHeader,
              transportState: row.transportState,
              attachmentsJson: linked,
            }),
            linked,
          },
      attachments: backupSha256
        ? linked.flatMap((file) =>
            file.backupFile
              ? [
                  {
                    downloadTokenHash: file.downloadTokenHash,
                    filename: file.filename,
                    contentType: file.contentType,
                    file: file.backupFile,
                  },
                ]
              : []
          )
        : [],
    });
  }

  return { rows, more, cost };
}

/** What a backup keeps of the mailbox beside its mail (worker/backups/mail-backup.ts). */
export function backupSettings(m: MailboxContext) {
  return {
    folders: m.db.select().from(folders).all(),
    systemFolderOrder: m.db.select().from(systemFolderOrder).all(),
    rules: m.db.select().from(mailRules).orderBy(asc(mailRules.position)).all(),
    autoReply: autoReplies.getAutoReply(m),
    autoReplyLog: m.db.select().from(autoReplyLog).all(),
    ai: m.db.select().from(mailboxAiConfiguration).get() ?? null,
    // Blocks and "Not spam"; the counters come back with the mail.
    senders: m.db
      .select({
        address: senders.address,
        domain: senders.domain,
        blockedAt: senders.blockedAt,
        trustedAt: senders.trustedAt,
      })
      .from(senders)
      .where(or(isNotNull(senders.blockedAt), isNotNull(senders.trustedAt)))
      .all(),
  };
}

export type BackupDraftKey = { userId: string; id: string };

/** Restoring MIME gives attachments fresh IDs. Equal files keep their order within each delivery type. */
function portableForwardFiles(files: Email["attachmentsJson"]) {
  const occurrences = new Map<string, number>();

  return files.map((file) => {
    const key = JSON.stringify([file.filename, file.size, file.delivery]);
    const index = occurrences.get(key) ?? 0;
    occurrences.set(key, index + 1);

    return { id: file.id, key: `${key}:${index}` };
  });
}

/** Read full draft bodies in small pages. A SQLite row may be up to 2 MiB,
 * and a Durable Object RPC response is limited to 32 MiB. */
export function listBackupDrafts(
  m: MailboxContext,
  after: BackupDraftKey | null
) {
  return m.db
    .select({
      ...getTableColumns(drafts),
      sourceMessageId: emails.messageIdHeader,
      sourceFiles: sql<
        Email["attachmentsJson"] | null
      >`case when ${drafts.forwardedAttachmentIds} is not null then ${emails.attachmentsJson} end`.mapWith(
        emails.attachmentsJson
      ),
    })
    .from(drafts)
    .leftJoin(emails, eq(emails.id, drafts.sourceEmailId))
    .where(
      after
        ? sql`(${drafts.userId}, ${drafts.id}) > (${after.userId}, ${after.id})`
        : undefined
    )
    .orderBy(asc(drafts.userId), asc(drafts.id))
    .limit(8)
    .all()
    .map(({ sourceFiles, forwardedAttachmentIds, ...draft }) => ({
      ...draft,
      forwardedFiles: forwardedAttachmentIds
        ? portableForwardFiles(sourceFiles ?? [])
            .filter((file) => forwardedAttachmentIds.includes(file.id))
            .map((file) => file.key)
        : null,
    }));
}

/**
 * Adds what `settings` holds that the mailbox lacks; nothing here is
 * changed. Folders match by name, rules by id (their folders follow the
 * names), a sender's block or trust only where the sender has neither, and
 * the auto-reply, its log and the AI instructions only if none is set.
 * Reports unapplied settings so the CLI can retry this line.
 */
export function restoreSettings(
  m: MailboxContext,
  settings: MailboxBackupSettings
) {
  let added = 0;
  const skipped = new Set<string>();

  m.state.storage.transactionSync(() => {
    const folderIds = new Map<string, string>();
    const missingFolders = new Set<string>();

    // Folders a person placed keep their place; new ones, and those the
    // restore's own message lines just created, take the saved one.
    const imported = new Set(
      m.state.storage.kv.get<string[]>(IMPORTED_FOLDERS_KEY)
    );

    const before = new Set(
      m.db
        .select({ id: folders.id })
        .from(folders)
        .all()
        .map((row) => row.id)
        .filter((id) => !imported.has(id))
    );

    for (const folder of settings.folders) {
      // Created at the end: the saved place is set just below.
      const placed = mailboxImport.importFolder(m, folder.name, "end");

      if ("skipped" in placed) {
        missingFolders.add(folder.id);
        skipped.add(
          mailboxImport.importFolderError(folder.name, placed.skipped)
        );
        continue;
      }

      folderIds.set(folder.id, placed.id);

      if (!before.has(placed.id)) {
        m.db
          .update(folders)
          .set({ sortOrder: folder.sortOrder })
          .where(eq(folders.id, placed.id))
          .run();
        added += 1;
      }
    }

    m.state.storage.kv.delete(IMPORTED_FOLDERS_KEY);

    for (const row of settings.systemFolderOrder) {
      added += m.db
        .insert(systemFolderOrder)
        .values(row)
        .onConflictDoNothing()
        .returning()
        .all().length;
    }

    const rules = m.db
      .select({ id: mailRules.id, position: mailRules.position })
      .from(mailRules)
      .all();

    const ruleIds = new Set(rules.map((rule) => rule.id));
    let position = Math.max(0, ...rules.map((rule) => rule.position));

    for (const rule of settings.rules) {
      if (ruleIds.has(rule.id)) continue;

      if (ruleIds.size >= MAX_RULES) {
        skipped.add("rules limit");
        break;
      }

      // Rules are appended in order. Resume from this rule once its folder fits.
      if (
        rule.actionsJson.some(
          (action) =>
            action.type === "moveToFolder" &&
            missingFolders.has(action.folderId)
        )
      ) {
        break;
      }

      ruleIds.add(rule.id);
      position += 1;
      m.db
        .insert(mailRules)
        .values({
          ...rule,
          position,
          // A folder deleted before the backup keeps its old id: still "deleted".
          actionsJson: rule.actionsJson.map((action) =>
            action.type === "moveToFolder"
              ? {
                  ...action,
                  folderId: folderIds.get(action.folderId) ?? action.folderId,
                }
              : action
          ),
        })
        .run();
      added += 1;
    }

    const autoReply = settings.autoReply
      ? m.db
          .insert(autoReplySettings)
          .values({ ...settings.autoReply, id: 1 })
          .onConflictDoNothing()
          .returning()
          .all()
      : [];

    if (autoReply.length) {
      added += 1;

      for (const row of settings.autoReplyLog) {
        m.db.insert(autoReplyLog).values(row).onConflictDoNothing().run();
      }
    }

    if (settings.ai) {
      added += m.db
        .insert(mailboxAiConfiguration)
        .values(settings.ai)
        .onConflictDoNothing()
        .returning()
        .all().length;
    }

    for (const sender of settings.senders) {
      added += m.db
        .insert(senders)
        .values(sender)
        .onConflictDoUpdate({
          target: senders.address,
          set: {
            blockedAt: sql`excluded.blocked_at`,
            trustedAt: sql`excluded.trusted_at`,
          },
          setWhere: and(isNull(senders.blockedAt), isNull(senders.trustedAt)),
        })
        .returning()
        .all().length;
    }
  });

  if (added) {
    m.forgetParticipants();
    void m.announce({ inboxChanged: false });
  }

  return { changed: added > 0, skipped: [...skipped] };
}

/**
 * Adds a person's draft unless they have one with its id. A reply or
 * forward finds its message by its id, the id the restored copy got
 * (`restoredSource.id`), or its Message-ID (a copy already here); without
 * one it becomes a new message with the same contents.
 */
export function restoreDraft(
  m: MailboxContext,
  userId: string,
  input: DraftInput,
  restoredSource: {
    id: string | null;
    messageId: string | null;
    forwardedFiles?: string[] | null;
  }
) {
  const copy = (messageId: string) =>
    m.db
      .select({
        id: emails.id,
        conversationId: emails.conversationId,
        attachmentsJson: emails.attachmentsJson,
      })
      .from(emails)
      .where(eq(emails.messageIdHeader, messageId))
      .get() ?? null;

  const source = input.sourceEmailId
    ? (m.getEmail(input.sourceEmailId) ??
      (restoredSource.id ? m.getEmail(restoredSource.id) : null) ??
      (restoredSource.messageId ? copy(restoredSource.messageId) : null))
    : null;

  const draft: DraftInput = source
    ? {
        ...input,
        sourceEmailId: source.id,
        forwardedAttachmentIds: restoredSource.forwardedFiles
          ? portableForwardFiles(source.attachmentsJson)
              .filter((file) =>
                restoredSource.forwardedFiles?.includes(file.key)
              )
              .map((file) => file.id)
          : input.forwardedAttachmentIds,
        conversationId: source.conversationId,
      }
    : {
        ...input,
        kind: "compose",
        sourceEmailId: null,
        forwardedAttachmentIds: null,
        conversationId: null,
        replyMode: null,
      };

  const result = mailboxDrafts.writeDraft(
    m,
    userId,
    draft,
    0,
    mailboxDrafts.getDraft(m, userId, input.id)
  );

  if (result.status === "saved") {
    mailboxDrafts.announceDrafts(m, true);
  }

  if (result.status === "conflict" && result.draft?.id !== input.id) {
    return "replyExists";
  }

  return result.status;
}

/**
 * Forgets every backup hash: the address stopped keeping mail, so its
 * objects may be swept once no kept snapshot names them, and the hashes
 * would then name objects that are gone.
 */
export function clearBackupHashes(m: MailboxContext) {
  m.db
    .update(emails)
    .set({ backupSha256: null })
    .where(isNotNull(emails.backupSha256))
    .run();
}

export type BackupHash = {
  id: string;
  source: string;
  sha256: string;
  files?: Record<string, BackupFile>;
};

export function setBackupHashes(m: MailboxContext, hashes: BackupHash[]) {
  m.state.storage.transactionSync(() => {
    for (const { id, source, sha256, files } of hashes) {
      const current = m.db
        .select({
          rawMimeR2Key: emails.rawMimeR2Key,
          messageIdHeader: emails.messageIdHeader,
          transportState: emails.transportState,
          attachmentsJson: emails.attachmentsJson,
        })
        .from(emails)
        .where(eq(emails.id, id))
        .get();

      if (!current || backupSource(current) !== source) continue;

      const attachments =
        files &&
        current.attachmentsJson.map((file) =>
          files[file.id] ? { ...file, backupFile: files[file.id] } : file
        );

      m.db
        .update(emails)
        .set({ backupSha256: sha256, attachmentsJson: attachments })
        .where(eq(emails.id, id))
        .run();
    }
  });
}
