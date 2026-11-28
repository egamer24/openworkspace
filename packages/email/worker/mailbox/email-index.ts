import { insertOfficePreviewJobs } from "./office-preview-jobs";
import { emails } from "./schema";
import type { NewEmail } from "./schema";
import { recordCorrespondents } from "./senders";
import type { MailboxDatabase } from "./support";

/**
 * Stores one message, the one way every path does (delivery, sending,
 * import, tests): its row, its conversation and search rows, its Office
 * preview jobs and its correspondents. Call it inside a transaction. Null
 * when a message with its id is stored already.
 */
export function storeEmail(
  db: Pick<MailboxDatabase, "insert">,
  sql: SqlStorage,
  email: NewEmail
) {
  const inserted = db
    .insert(emails)
    .values(email)
    .onConflictDoNothing()
    .returning()
    .all()[0];

  if (!inserted) return null;
  indexInsertedEmail(sql, inserted.id);
  insertOfficePreviewJobs(db, email);
  recordCorrespondents(db, email);

  return inserted;
}

/**
 * Keeps the conversation projection and the search index in step with one
 * stored message. Call it inside the transaction that inserted the row, right
 * after the insert: it reads the row as stored (column defaults included), so
 * the conversation and the `email_search` row commit or roll back with it.
 */
export function indexInsertedEmail(sql: SqlStorage, emailId: string) {
  // A new message moves its conversation's latest message and timeline forward,
  // brings it back from Archive or Trash (and from Spam when it is a reply sent
  // from here), and marks which directions it has seen.
  sql.exec(
    `insert into conversations (
       id, latest_email_id, timeline_at, mailbox_state, folder_id, has_incoming, has_outgoing
     )
     select conversation_id, id, timeline_at, 'active', null,
       direction = 'incoming', direction = 'outgoing'
     from emails
     where id = ?
     on conflict (id) do update set
       latest_email_id = case
         when excluded.timeline_at > conversations.timeline_at
           or (
             excluded.timeline_at = conversations.timeline_at
             and excluded.latest_email_id > conversations.latest_email_id
           )
         then excluded.latest_email_id
         else conversations.latest_email_id
       end,
       timeline_at = max(conversations.timeline_at, excluded.timeline_at),
       mailbox_state = case
         when conversations.mailbox_state in ('archive', 'trash') then 'active'
         else conversations.mailbox_state
       end,
       has_incoming = conversations.has_incoming or excluded.has_incoming,
       has_outgoing = conversations.has_outgoing or excluded.has_outgoing`,
    emailId
  );
  sql.exec(
    "insert into email_search select * from email_search_document where email_id = ?",
    emailId
  );
}

/**
 * Moves every message of conversation `fromId` into `intoId`, inside the
 * caller's transaction: the messages, their search rows, and `intoId`'s
 * latest message, timeline and directions, which are recomputed from its
 * messages. `intoId` keeps its place (state and folder); `fromId` is removed.
 * Read states belong to messages and move with them.
 */
export function mergeConversation(
  sql: SqlStorage,
  fromId: string,
  intoId: string
) {
  sql.exec(
    "update emails set conversation_id = ? where conversation_id = ?",
    intoId,
    fromId
  );
  sql.exec(
    "update email_search set conversation_id = ? where conversation_id = ?",
    intoId,
    fromId
  );
  // Reply drafts follow their conversation, or they'd name one that's gone.
  sql.exec(
    "update drafts set conversation_id = ?, version = version + 1 where conversation_id = ?",
    intoId,
    fromId
  );
  refreshConversation(sql, intoId);
  sql.exec("delete from conversations where id = ?", fromId);
}

/**
 * Recomputes a conversation's latest message, timeline and directions from
 * the messages it holds, after messages moved in or out of it.
 */
export function refreshConversation(
  sql: SqlStorage,
  conversationId: string,
  excluding: string[] = []
) {
  sql.exec(
    `with remaining as (
       select id, timeline_at, direction from emails
       where conversation_id = ? and id not in (select value from json_each(?))
     )
     update conversations set
       latest_email_id = (select id from remaining order by timeline_at desc, id desc limit 1),
       timeline_at = (select max(timeline_at) from remaining),
       has_incoming = exists (select 1 from remaining where direction = 'incoming'),
       has_outgoing = exists (select 1 from remaining where direction = 'outgoing')
     where id = ? and exists (select 1 from remaining)`,
    conversationId,
    JSON.stringify(excluding),
    conversationId
  );
}
