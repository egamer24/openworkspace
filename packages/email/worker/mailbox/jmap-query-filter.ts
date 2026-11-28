import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import { draftSender } from "../mail/draft-sender";
import type { DraftSenders } from "../mail/draft-sender";
import { plainBody, readableDraftText } from "../mail/plain-body";
import { buildEmailSearchQuery, draftSearchMatcher } from "../mail/search";
import { draftSearchFields, draftSearchRows } from "./mailbox-drafts";
import type { MailboxDatabase } from "./support";

/** The JMAP Mailboxes an email (alias e) of conversation (alias c) is in, as a JSON array. */
export const EMAIL_MAILBOXES_SQL = `case
  when c.mailbox_state = 'trash' then json_array('trash')
  when e.direction = 'outgoing' and c.mailbox_state = 'active' then json_array('sent')
  when e.direction = 'outgoing' then json_array('sent', c.mailbox_state)
  when c.mailbox_state <> 'active' then json_array(c.mailbox_state)
  when c.folder_id is not null then json_array('inbox', c.folder_id)
  else json_array('inbox')
end`;

/**
 * An id list bound as one JSON parameter: a statement binds at most 100
 * parameters, and JMAP asks for up to 500 ids at a time.
 */
export const IDS = "(select cast(value as text) from json_each(?))";

/** Received mail without the person's read mark; sent mail is always read. */
export const unread = (userId: string) => ({
  sql: "(e.direction = 'incoming' and not exists (select 1 from email_read_states r where r.email_id = e.id and r.user_id = ?))",
  params: [userId],
});

export type JmapEmailFilter = {
  inMailbox?: string;
  inMailboxOtherThan?: string[];
  before?: number;
  after?: number;
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  hasKeyword?: string;
  notKeyword?: string;
  hasAttachment?: boolean;
};

const searchFields = [
  ["text", null],
  ["from", "sender"],
  ["to", "recipients"],
  ["subject", "subject"],
] as const;

function mailSearchTerms(filter: JmapEmailFilter) {
  return searchFields.flatMap(([field, column]) => {
    const value = filter[field]?.trim();

    return value ? [{ field, column, value }] : [];
  });
}

/** Drafts have no FTS row. Only this person's bounded set of drafts needs scanning. */
function matchingDraftIds(
  db: MailboxDatabase,
  userId: string,
  senders: DraftSenders | undefined,
  terms: ReturnType<typeof mailSearchTerms>
) {
  const searches = terms.map(({ field, value }) => ({
    field,
    matches: draftSearchMatcher(value),
  }));

  const allText = terms.some(({ field }) => field === "text");

  const rows = draftSearchRows(
    db,
    userId,
    allText ? "search" : "none",
    Boolean(senders?.aliases.length)
  ).all();

  const ids: string[] = [];

  for (const row of rows) {
    const sender = senders && draftSender(senders, row.parent);

    const headers = draftSearchFields(
      row,
      sender,
      plainBody(readableDraftText(row.bodyText, row.attachments), row.bodyHtml),
      row.forwarded
    );

    if (searches.every(({ field, matches }) => matches(headers[field]))) {
      ids.push(row.id);
    }
  }

  return ids;
}

/**
 * The matching emails and their requested order, shared by queries and changes.
 */
export function filteredEmails(db: MailboxDatabase, input: EmailQueryInput) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  const { filter } = input;

  const sources = [];
  const terms = mailSearchTerms(filter);
  const clauses = [];

  for (const { column, value } of terms) {
    const query = buildEmailSearchQuery(value);

    if (!query) {
      where.push("0");
      break;
    }

    clauses.push(column ? `${column} : (${query})` : query);
  }

  const search = clauses.join(" AND ");

  const attachmentFilter = (condition: string) =>
    filter.hasAttachment === undefined
      ? ""
      : ` and ${filter.hasAttachment ? "" : "not "}(${condition})`;

  const hasFile =
    "exists(select 1 from json_each(attachments_json) where value ->> 'disposition' = 'attachment')";

  // Forwarded files become regular attachments, including selected inline originals.
  const hasForwardFile = `kind = 'forward' and exists (
    select 1 from emails original, json_each(original.attachments_json) file
    where original.id = drafts.source_email_id and
      (drafts.forwarded_attachment_ids is null or file.value ->> 'id'
       in (select value from json_each(drafts.forwarded_attachment_ids)))
  )`;

  if (filter.inMailbox !== DRAFTS_FOLDER_ID) {
    const isUnread = unread(input.userId);
    sources.push(`select e.id, e.conversation_id, e.timeline_at, coalesce(e.sent_at, e.timeline_at) as sent_at, ${EMAIL_MAILBOXES_SQL} as mailbox_ids,
      ${isUnread.sql} as unread, 0 as is_draft
      from emails e join conversations c on c.id = e.conversation_id
      where 1 ${search ? "and e.id in (select email_id from email_search where email_search match ?)" : ""}
      ${attachmentFilter(hasFile)}`);
    params.push(...isUnread.params);

    if (search) params.push(search);
  }

  if (!filter.inMailbox || filter.inMailbox === DRAFTS_FOLDER_ID) {
    sources.push(`select id, id as conversation_id, updated_at as timeline_at, updated_at as sent_at, '["drafts"]' as mailbox_ids, 0 as unread, 1 as is_draft
      from drafts where user_id = ? ${attachmentFilter(`${hasFile} or (${hasForwardFile})`)} ${terms.length ? `and id in ${IDS}` : ""}`);
    params.push(input.userId);

    if (terms.length) {
      params.push(
        JSON.stringify(
          matchingDraftIds(db, input.userId, input.draftSenders, terms)
        )
      );
    }
  }

  if (filter.inMailbox) {
    where.push(
      `exists (select 1 from json_each(mailbox_ids) m where m.value = ?)`
    );
    params.push(filter.inMailbox);
  }

  // In some Mailbox other than these (RFC 8621 §4.4.1).
  if (filter.inMailboxOtherThan?.length) {
    where.push(
      `exists (select 1 from json_each(mailbox_ids) m where m.value not in ${IDS})`
    );
    params.push(JSON.stringify(filter.inMailboxOtherThan));
  }

  if (filter.before !== undefined) {
    where.push("timeline_at < ?");
    params.push(filter.before);
  }

  if (filter.after !== undefined) {
    where.push("timeline_at >= ?");
    params.push(filter.after);
  }

  if (filter.hasKeyword === "$seen") where.push("not unread");

  if (filter.notKeyword === "$seen") where.push("unread");

  if (filter.hasKeyword === "$draft") where.push("is_draft");

  if (filter.notKeyword === "$draft") where.push("not is_draft");

  const sort = input.sort.length
    ? input.sort
    : [{ property: "receivedAt", isAscending: false }];

  const columns = sort.map(
    ({ property, isAscending }) =>
      `${property === "sentAt" ? "sent_at" : "timeline_at"} ${isAscending ? "asc" : "desc"}`
  );

  const order = `order by ${columns.join(", ")}, id ${sort[0]?.isAscending ? "asc" : "desc"}`;

  const filtered = `from (${sources.join(" union all ")})
    ${where.length ? `where ${where.join(" and ")}` : ""}`;

  // Collapse after filtering: keep the first match in each thread in list order.
  const matches = input.collapseThreads
    ? `from (select id, conversation_id, timeline_at, sent_at,
        row_number() over (partition by conversation_id ${order}) as thread_rank
        ${filtered}) where thread_rank = 1`
    : filtered;

  return { matches, order, params };
}

export type EmailQueryInput = {
  draftSenders?: DraftSenders;
  userId: string;
  filter: JmapEmailFilter;
  sort: { property: string; isAscending: boolean }[];
  collapseThreads: boolean;
};
