import { asc, count, eq } from "drizzle-orm";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import {
  defaultSystemFolderOrder,
  systemFolderDefinitions,
} from "./folder-model";
import { EMAIL_MAILBOXES_SQL, unread } from "./jmap-query-filter";
import { systemFolders } from "./mailbox-folders";
import { drafts, folders } from "./schema";
import type { MailboxContext } from "./support";

export function mailboxIds(m: MailboxContext) {
  const custom = m.db
    .select({ id: folders.id })
    .from(folders)
    .orderBy(asc(folders.sortOrder), asc(folders.name))
    .all();

  return [...systemFolderDefinitions, ...custom, { id: DRAFTS_FOLDER_ID }].map(
    (row) => row.id
  );
}

function messageCounts(sql: SqlStorage, userId: string) {
  const isUnread = unread(userId);

  return new Map(
    sql
      .exec<{
        mailbox: string;
        total: number;
        unread: number;
        threads: number;
        unread_threads: number;
      }>(
        `
      select mailbox,
        count(*) as total,
        sum(is_unread) as unread,
        count(distinct conversation_id) as threads,
        count(distinct case when is_unread then conversation_id end) as unread_threads
      from (
        select m.value as mailbox, e.conversation_id, ${isUnread.sql} as is_unread
        from emails e join conversations c on c.id = e.conversation_id,
          json_each(${EMAIL_MAILBOXES_SQL}) m
      )
      group by mailbox`,
        ...isUnread.params
      )
      .toArray()
      .map((row) => [row.mailbox, row])
  );
}

/** Without counts, Mailbox/query, import and metadata-only gets read just the folders. */
export function mailboxes(
  m: MailboxContext,
  userId: string,
  withCounts: boolean
) {
  const system = systemFolders(m).map(({ id, name, sortOrder }) => ({
    id,
    name,
    sortOrder,
    role: id === "spam" ? "junk" : id,
  }));

  const custom = m.db
    .select({
      id: folders.id,
      name: folders.name,
      sortOrder: folders.sortOrder,
    })
    .from(folders)
    .orderBy(asc(folders.sortOrder), asc(folders.name))
    .all();

  const sent = system.find((row) => row.id === "sent");

  const rows = [
    ...system,
    ...custom.map((folder) => ({ ...folder, role: null })),
    {
      id: DRAFTS_FOLDER_ID,
      name: "Drafts",
      role: "drafts",
      sortOrder: (sent?.sortOrder ?? defaultSystemFolderOrder("sent")) + 1,
    },
  ];

  if (!withCounts) return rows;
  const counts = messageCounts(m.state.storage.sql, userId);

  const draftCount =
    m.db
      .select({ total: count() })
      .from(drafts)
      .where(eq(drafts.userId, userId))
      .get()?.total ?? 0;

  return rows.map((row) => {
    const countsHere = counts.get(row.id);
    const isDrafts = row.id === DRAFTS_FOLDER_ID;

    return {
      ...row,
      totalEmails: isDrafts ? draftCount : (countsHere?.total ?? 0),
      unreadEmails: isDrafts ? 0 : (countsHere?.unread ?? 0),
      totalThreads: isDrafts ? draftCount : (countsHere?.threads ?? 0),
      unreadThreads: isDrafts ? 0 : (countsHere?.unread_threads ?? 0),
    };
  });
}

export type JmapMailboxRow = ReturnType<typeof mailboxes>[number];
