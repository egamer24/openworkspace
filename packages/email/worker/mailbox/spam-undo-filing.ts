import { isDeepStrictEqual } from "node:util";

import { inJsonList } from "@open-workspace/core/module";
import { count } from "drizzle-orm";

import type { MailboxState } from "../../shared/mail";
import { emails, folders } from "./schema";
import type { MailboxContext } from "./support";

type Thread = {
  id: string;
  mailbox_state: MailboxState;
  folder_id: string | null;
  state_changed_at: number | null;
  latest_email_id: string;
  timeline_at: number;
  has_incoming: number;
  has_outgoing: number;
  count: number;
};

export type SpamFiling = {
  messages: ReturnType<typeof filingMessages>;
  threadsBefore: Thread[];
  threadsAfter: Thread[];
  threadIds: string[];
};

export function threads(m: MailboxContext, ids: string[]) {
  return m.state.storage.sql
    .exec<Thread>(
      `select id, mailbox_state, folder_id, state_changed_at, latest_email_id, timeline_at, has_incoming, has_outgoing,
    (select count(*) from emails where conversation_id = c.id) as count from conversations c
    where id in (select value from json_each(?)) order by id`,
      JSON.stringify(ids)
    )
    .toArray();
}

export function filingMessages(m: MailboxContext, ids: string[]) {
  return m.db
    .select({
      id: emails.id,
      conversation_id: emails.conversationId,
      split_from_conversation_id: emails.splitFromConversationId,
      report_label: emails.reportLabel,
    })
    .from(emails)
    .where(inJsonList(emails.conversationId, ids))
    .all();
}

export function canRestoreFiling(m: MailboxContext, receipt: SpamFiling) {
  if (!isDeepStrictEqual(threads(m, receipt.threadIds), receipt.threadsAfter)) {
    return false;
  }

  const previousFolders = [
    ...new Set(
      receipt.threadsBefore.flatMap((thread) =>
        thread.folder_id ? [thread.folder_id] : []
      )
    ),
  ];

  if (!previousFolders.length) return true;

  const existing = m.db
    .select({ count: count() })
    .from(folders)
    .where(inJsonList(folders.id, previousFolders))
    .get();

  return existing?.count === previousFolders.length;
}

/** Restore the exact messages that split or rejoined, including search and open reply drafts. */
export function restoreFiling(m: MailboxContext, receipt: SpamFiling) {
  const { sql } = m.state.storage;
  const messages = JSON.stringify(receipt.messages);
  const afterIds = new Set(receipt.threadsAfter.map((t) => t.id));
  const priorIds = new Set(receipt.threadsBefore.map((t) => t.id));

  const regrouped =
    afterIds.size !== priorIds.size ||
    [...afterIds].some((id) => !priorIds.has(id));

  sql.exec(
    `with prior as (select value ->> '$.id' as id, value ->> '$.conversation_id' as thread,
      value ->> '$.split_from_conversation_id' as split, value ->> '$.report_label' as label from json_each(?))
    update emails set conversation_id = prior.thread, split_from_conversation_id = prior.split, report_label = prior.label
    from prior where emails.id = prior.id and (emails.conversation_id is not prior.thread or emails.split_from_conversation_id is not prior.split or emails.report_label is not prior.label)`,
    messages
  );
  sql.exec(
    `insert into conversations(id, latest_email_id, timeline_at, has_incoming, has_outgoing, mailbox_state, folder_id, state_changed_at)
    select value ->> '$.id', value ->> '$.latest_email_id', value ->> '$.timeline_at', value ->> '$.has_incoming',
      value ->> '$.has_outgoing', value ->> '$.mailbox_state', value ->> '$.folder_id', value ->> '$.state_changed_at'
    from json_each(?) where true on conflict(id) do update set latest_email_id=excluded.latest_email_id,
      timeline_at=excluded.timeline_at, has_incoming=excluded.has_incoming, has_outgoing=excluded.has_outgoing,
      mailbox_state=excluded.mailbox_state, folder_id=excluded.folder_id, state_changed_at=excluded.state_changed_at`,
    JSON.stringify(receipt.threadsBefore)
  );

  // Search and reply drafts follow the source message only when Undo changes its thread.
  if (!regrouped) return;

  for (const thread of receipt.threadsAfter) {
    if (!priorIds.has(thread.id)) {
      sql.exec("delete from conversations where id = ?", thread.id);
    }
  }

  const sources = new Map<string, string[]>();

  for (const message of receipt.messages) {
    const group = sources.get(message.conversation_id);

    if (group) group.push(message.id);
    else sources.set(message.conversation_id, [message.id]);
  }

  for (const [threadId, group] of sources) {
    const ids = JSON.stringify(group);
    sql.exec(
      `update email_search set conversation_id = ? where conversation_id <> ? and email_id in (select value from json_each(?))`,
      threadId,
      threadId,
      ids
    );
    sql.exec(
      `update drafts set conversation_id = ?, version = version + 1 where conversation_id <> ? and source_email_id in (select value from json_each(?))`,
      threadId,
      threadId,
      ids
    );
  }
}
