import { createDb } from "@open-workspace/core/module";
import { and, count, eq, sql } from "drizzle-orm";

import { mailboxCounts } from "../db/schema";
import { systemFolderPredicate } from "./folder-model";
import { emails, conversations, emailReadStates } from "./schema";
import type { MailboxDatabase } from "./support";

/**
 * A mailbox's inbox counts as D1 keeps them (see `mailboxCounts` in
 * worker/db/schema.ts): incoming inbox messages, and how many of them each
 * person has read. A person's unread count is the difference.
 */
export type InboxCounts = {
  incomingCount: number;
  readCounts: Map<string, number>;
};

const incomingInbox = and(
  eq(emails.direction, "incoming"),
  sql.raw(systemFolderPredicate("inbox", "conversations"))
);

/** The inbox counts from the mailbox's own SQLite. */
export function readInboxCounts(db: MailboxDatabase) {
  const [incoming] = db
    .select({ total: count() })
    .from(emails)
    .innerJoin(conversations, eq(conversations.id, emails.conversationId))
    .where(incomingInbox)
    .all();

  const reads = db
    .select({ userId: emailReadStates.userId, total: count() })
    .from(emailReadStates)
    .innerJoin(emails, eq(emails.id, emailReadStates.emailId))
    .innerJoin(conversations, eq(conversations.id, emails.conversationId))
    .where(incomingInbox)
    .groupBy(emailReadStates.userId)
    .all();

  return {
    incomingCount: incoming.total,
    readCounts: new Map(reads.map((row) => [row.userId, row.total])),
  };
}

/** A web-visible change outside the inbox still advances the version clients compare. */
export async function advanceInboxCountsVersion(
  binding: D1Database,
  mailboxId: string,
  version: number
) {
  const session = binding.withSession("first-primary");

  const result = await createDb(session)
    .update(mailboxCounts)
    .set({ version, updatedAt: new Date() })
    .where(eq(mailboxCounts.mailboxId, mailboxId))
    .run();

  return result.meta.changes ? { bookmark: session.getBookmark() } : null;
}

/**
 * Writes the counts to D1 in one batch on the primary and returns the
 * session bookmark after it (null where D1 has none, e.g. locally). A
 * mailbox that is not (or no longer) in D1 has nothing to write.
 * With `previous` (what the last successful write stored), only people
 * whose read count changed are written; without it, the mailbox's rows are
 * replaced.
 */
export async function writeInboxCounts(
  binding: D1Database,
  input: {
    mailboxId: string;
    version: number;
    counts: InboxCounts;
    previous: InboxCounts | null;
  }
) {
  const { mailboxId, version, counts, previous } = input;
  const session = binding.withSession("first-primary");

  const statements = [
    session
      .prepare(`
      insert into mailbox_counts (mailbox_id, incoming_count, version, updated_at)
      select id, ?, ?, ? from mailboxes where id = ?
      on conflict (mailbox_id) do update set
        incoming_count = excluded.incoming_count,
        version = excluded.version,
        updated_at = excluded.updated_at
    `)
      .bind(counts.incomingCount, version, Date.now(), mailboxId),
  ];

  if (!previous) {
    statements.push(
      session
        .prepare("delete from mailbox_read_counts where mailbox_id = ?")
        .bind(mailboxId)
    );
  }

  const upsert = `
    insert into mailbox_read_counts (mailbox_id, user_id, read_count)
    select id, ?, ? from mailboxes where id = ?
    on conflict (mailbox_id, user_id) do update set read_count = excluded.read_count
  `;

  for (const [userId, readCount] of counts.readCounts) {
    if (previous && previous.readCounts.get(userId) === readCount) continue;
    statements.push(session.prepare(upsert).bind(userId, readCount, mailboxId));
  }

  for (const userId of previous?.readCounts.keys() ?? []) {
    if (!counts.readCounts.has(userId)) {
      statements.push(session.prepare(upsert).bind(userId, 0, mailboxId));
    }
  }

  await session.batch(statements);

  return session.getBookmark();
}
