import { inJsonList } from "@open-workspace/core/module";
/** Deleting mail for good: conversations, the files they reference, and Trash and Spam retention. */
import { and, asc, eq, inArray, isNotNull, lte, sql } from "drizzle-orm";

import { officePreviewExtension } from "../../shared/office-preview";
import { keysAwaitingArchive } from "../mail/archive";
import { inboundMessageId } from "../mail/inbound";
import {
  mailboxOwnsObject,
  OFFICE_PREVIEW_SUFFIX,
  officePreviewKey,
} from "../mail/storage-keys";
import { refreshConversation } from "./email-index";
import { retentionRules } from "./retention";
import type { RetentionFolder } from "./retention";
import {
  conversations,
  drafts,
  emails,
  pendingInbound,
  pendingObjectDeletions,
} from "./schema";
import type { MailboxContext } from "./support";
import {
  ALARM_WAKE_DELAY_MS,
  ARCHIVE_WAIT_MS,
  OBJECT_DELETION_ALARM_BATCH_SIZE,
  RETENTION_BATCH_SIZE,
  retryDelay,
  stringListJson,
} from "./support";

/** Deletes conversations that are all in `fromState` (Trash unless emptying Spam). */
export function permanentlyDeleteConversations(
  m: MailboxContext,
  conversationIds: string[],
  fromState: RetentionFolder = "trash"
) {
  return deleteMail(m, conversationIds, "conversation", fromState);
}

export function permanentlyDeleteEmails(m: MailboxContext, ids: string[]) {
  return deleteMail(m, ids, "email", "trash");
}

async function deleteMail(
  m: MailboxContext,
  ids: string[],
  target: "conversation" | "email",
  fromState: RetentionFolder
) {
  if (!ids.length) return { deletedIds: [] };
  // Arm cleanup before selecting rows. The selection, file checks and delete
  // then run synchronously, so a concurrent move out of Trash wins cleanly.
  const cleanupAt = new Date();
  const column = target === "email" ? emails.id : emails.conversationId;

  const matches = and(
    eq(conversations.mailboxState, fromState),
    inJsonList(column, ids)
  );

  const mayNeedCleanup = m.db
    .select({ id: emails.id })
    .from(emails)
    .innerJoin(conversations, eq(emails.conversationId, conversations.id))
    .where(
      and(
        matches,
        sql`(${emails.bodyHtmlR2Key} is not null or ${emails.rawMimeR2Key} is not null or json_array_length(${emails.attachmentsJson}) > 0)`
      )
    )
    .limit(1)
    .get();

  if (mayNeedCleanup) {
    await m.scheduleAlarm(cleanupAt.getTime() + ALARM_WAKE_DELAY_MS);
  }

  const storedEmails = m.db
    .select({
      id: emails.id,
      conversationId: emails.conversationId,
      direction: emails.direction,
      bodyHtmlR2Key: emails.bodyHtmlR2Key,
      rawMimeR2Key: emails.rawMimeR2Key,
      attachmentsJson: emails.attachmentsJson,
    })
    .from(emails)
    .innerJoin(conversations, eq(emails.conversationId, conversations.id))
    .where(matches)
    .all();

  if (!storedEmails.length) return { deletedIds: [] };
  const selected = storedEmails.map((email) => email.id);

  const candidates = [
    ...new Set(storedEmails.map((email) => email.conversationId)),
  ];

  const selectedIds = sql`(select value from json_each(${stringListJson(selected)}))`;
  const threadIds = sql`(select value from json_each(${stringListJson(candidates)}))`;

  const incomingEmailIds = new Set(
    storedEmails.flatMap((email) =>
      email.direction === "incoming" ? [email.id] : []
    )
  );

  const pendingInboundIds = incomingEmailIds.size
    ? m.db
        .select({ id: pendingInbound.id })
        .from(pendingInbound)
        .all()
        .flatMap((job) =>
          incomingEmailIds.has(inboundMessageId(job.id)) ? [job.id] : []
        )
    : [];

  const pendingInboundIdsJson = stringListJson(pendingInboundIds);

  const objectKeys = [
    ...new Set(
      storedEmails.flatMap((email) => [
        ...(email.bodyHtmlR2Key ? [email.bodyHtmlR2Key] : []),
        ...(email.rawMimeR2Key ? [email.rawMimeR2Key] : []),
        ...email.attachmentsJson.flatMap((attachment) => [
          attachment.r2Key,
          ...(officePreviewExtension(attachment.filename)
            ? [officePreviewKey(attachment.r2Key)]
            : []),
        ]),
      ])
    ),
  ];

  // Deleted with them: their conversations, and their deliveries still queued.
  const referenced = referencedObjectKeys(
    m,
    objectKeys,
    selected,
    pendingInboundIds
  );

  const mailboxId = m.state.id.name ?? "";

  const ownedObjectKeys = objectKeys.filter(
    (objectKey) =>
      mailboxOwnsObject(mailboxId, objectKey) && !referenced.has(objectKey)
  );

  m.db.transaction((tx) => {
    tx.run(
      sql`delete from pending_office_previews where email_id in ${selectedIds}`
    );

    for (const objectKey of ownedObjectKeys) {
      tx.insert(pendingObjectDeletions)
        .values({ objectKey, nextAttemptAt: cleanupAt })
        .onConflictDoNothing()
        .run();
    }

    if (pendingInboundIds.length) {
      tx.delete(pendingInbound)
        .where(sql`${pendingInbound.id} in (
          select cast(value as text) from json_each(${pendingInboundIdsJson})
        )`)
        .run();
    }

    // A saved reply or forward must still open after its source is gone.
    tx.update(drafts)
      .set({
        kind: "compose",
        sourceEmailId: null,
        conversationId: null,
        replyMode: null,
        version: sql`${drafts.version} + 1`,
      })
      .where(sql`${drafts.sourceEmailId} in ${selectedIds}`)
      .run();

    tx.run(sql`delete from email_search where email_id in ${selectedIds}`);
    tx.run(sql`delete from email_read_states where email_id in ${selectedIds}`);

    if (target === "email") {
      // Move the latest-email foreign key to a survivor before deleting the
      // messages. A thread with no survivors still points at a selected id.
      for (const id of candidates) {
        refreshConversation(m.state.storage.sql, id, selected);
      }
    }

    tx.run(
      sql`delete from conversations where id in ${threadIds} and latest_email_id in ${selectedIds}`
    );
    tx.delete(emails)
      .where(sql`${emails.id} in ${selectedIds}`)
      .run();
  });
  m.forgetParticipants();
  void m.announce();

  return { deletedIds: target === "email" ? selected : candidates };
}

export function referencedObjectKeys(
  m: MailboxContext,
  objectKeys: string[],
  excludedEmailIds: string[],
  excludedDeliveryIds: string[] = []
) {
  if (!objectKeys.length) return new Set<string>();

  // One pass over what still points at files, each branch narrowed to the
  // candidates: a key per message would scan every message per key.
  const rows = m.state.storage.sql
    .exec<{ object_key: string }>(
      `
    with
      candidate_keys(object_key) as (
        select cast(value as text) from json_each(?1)
      ),
      excluded_emails(id) as (
        select cast(value as text) from json_each(?2)
      ),
      excluded_deliveries(id) as (
        select cast(value as text) from json_each(?3)
      ),
      kept_messages as (
        select body_html_r2_key, raw_mime_r2_key, attachments_json
        from emails
        where id not in (select id from excluded_emails)
      ),
      -- Few terms: a Durable Object's SQLite allows only a short compound select.
      used(object_key) as (
        select message_key.value
        from kept_messages,
          json_each(json_array(body_html_r2_key, raw_mime_r2_key)) message_key
        union all
        -- Each file, and the PDF preview of an Office one.
        select file_key.value
        from kept_messages,
          json_each(kept_messages.attachments_json) attachment,
          json_each(json_array(
            json_extract(attachment.value, '$.r2Key'),
            json_extract(attachment.value, '$.r2Key') || ?4
          )) file_key
        union all
        select json_extract(attachment.value, '$.r2Key')
        from drafts, json_each(drafts.attachments_json) attachment
        union all
        -- A delivery still queued reads its raw copy.
        select raw_object_key from pending_inbound
        where id not in (select id from excluded_deliveries)
      )
    select distinct object_key from used
    where object_key in (select object_key from candidate_keys)
  `,
      stringListJson(objectKeys),
      stringListJson(excludedEmailIds),
      stringListJson(excludedDeliveryIds),
      OFFICE_PREVIEW_SUFFIX
    )
    .toArray();

  return new Set(rows.map((row) => row.object_key));
}

export async function processObjectDeletionJobs(
  m: MailboxContext,
  now: number
) {
  const jobs = m.db
    .select()
    .from(pendingObjectDeletions)
    .where(lte(pendingObjectDeletions.nextAttemptAt, new Date(now)))
    .orderBy(asc(pendingObjectDeletions.nextAttemptAt))
    .limit(OBJECT_DELETION_ALARM_BATCH_SIZE)
    .all();

  if (!jobs.length) return;
  const objectKeys = jobs.map((job) => job.objectKey);
  const referenced = referencedObjectKeys(m, objectKeys, []);

  const retainedKeys = objectKeys.filter((key) => referenced.has(key));

  if (retainedKeys.length) {
    m.db
      .delete(pendingObjectDeletions)
      .where(inArray(pendingObjectDeletions.objectKey, retainedKeys))
      .run();
  }

  // Raw copies the mail archive doesn't have yet stay until it does.
  const awaitingArchive = await keysAwaitingArchive(
    m.env,
    objectKeys.filter((key) => !referenced.has(key))
  ).catch(() => new Set(objectKeys));

  for (const key of awaitingArchive) {
    m.db
      .update(pendingObjectDeletions)
      .set({ nextAttemptAt: new Date(now + ARCHIVE_WAIT_MS) })
      .where(eq(pendingObjectDeletions.objectKey, key))
      .run();
  }

  const deletableJobs = jobs.filter(
    (job) =>
      !referenced.has(job.objectKey) && !awaitingArchive.has(job.objectKey)
  );

  if (!deletableJobs.length) return;
  const deletableKeys = deletableJobs.map((job) => job.objectKey);

  try {
    await m.env.MAIL_STORAGE.delete(deletableKeys);
    m.db
      .delete(pendingObjectDeletions)
      .where(inArray(pendingObjectDeletions.objectKey, deletableKeys))
      .run();
  } catch (error) {
    for (const job of deletableJobs) {
      const attempts = job.attempts + 1;
      m.db
        .update(pendingObjectDeletions)
        .set({
          attempts,
          nextAttemptAt: new Date(now + retryDelay(attempts)),
        })
        .where(eq(pendingObjectDeletions.objectKey, job.objectKey))
        .run();
    }

    console.error("Could not delete permanent message objects", error);
  }
}

/** Permanently deletes one batch from Trash or Spam; callers repeat while `remaining > 0`. */
export async function emptyFolder(m: MailboxContext, state: RetentionFolder) {
  const ids = m.db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.mailboxState, state))
    .orderBy(asc(conversations.timelineAt))
    .limit(RETENTION_BATCH_SIZE)
    .all()
    .map((row) => row.id);

  const result = ids.length
    ? await permanentlyDeleteConversations(m, ids, state)
    : { deletedIds: [] };

  const remaining =
    m.db
      .select({ count: sql<number>`count(*)` })
      .from(conversations)
      .where(eq(conversations.mailboxState, state))
      .all()[0]?.count ?? 0;

  return { deletedIds: result.deletedIds, remaining };
}

export async function processRetention(m: MailboxContext, now: number) {
  for (const { state, ms } of retentionRules(m.env)) {
    const expired = m.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.mailboxState, state),
          lte(conversations.stateChangedAt, new Date(now - ms))
        )
      )
      .orderBy(asc(conversations.stateChangedAt))
      .limit(RETENTION_BATCH_SIZE)
      .all()
      .map((row) => row.id);

    if (expired.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Trash then Spam, one bounded batch each
      await permanentlyDeleteConversations(m, expired, state);
    }
  }
}

/** When the oldest Trash or Spam conversation reaches its retention limit. */
export function nextRetentionAt(m: MailboxContext) {
  const due = retentionRules(m.env).flatMap(({ state, ms }) => {
    const oldest = m.db
      .select({ at: conversations.stateChangedAt })
      .from(conversations)
      .where(
        and(
          eq(conversations.mailboxState, state),
          isNotNull(conversations.stateChangedAt)
        )
      )
      .orderBy(asc(conversations.stateChangedAt))
      .limit(1)
      .all()[0]?.at;

    return oldest ? [oldest.getTime() + ms] : [];
  });

  return due.length > 0 ? Math.min(...due) : null;
}

/**
 * Queues this mailbox's objects for deletion. The queue skips a key a
 * message or draft still holds, and one the archive doesn't have yet.
 */
export function queueObjectDeletions(m: MailboxContext, objectKeys: string[]) {
  const mailboxId = m.state.id.name ?? "";

  const owned = objectKeys.filter((key) => mailboxOwnsObject(mailboxId, key));

  if (!owned.length) return false;
  const cleanupAt = new Date();

  for (const objectKey of new Set(owned)) {
    m.db
      .insert(pendingObjectDeletions)
      .values({ objectKey, nextAttemptAt: cleanupAt })
      .onConflictDoNothing()
      .run();
  }

  return true;
}

export async function forgetObjects(m: MailboxContext, objectKeys: string[]) {
  if (queueObjectDeletions(m, objectKeys)) {
    await m.scheduleAlarm(Date.now() + ALARM_WAKE_DELAY_MS);
  }
}
