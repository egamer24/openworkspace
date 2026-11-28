import { inJsonList } from "@open-workspace/core/module";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  exists,
  gt,
  notExists,
  inArray,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { DRAFTS_FOLDER_ID, sortFolders } from "../../shared/folder-order";
/** What the app reads: conversation lists and views, folders and counts, attachments, read state. */
import type { DraftSenders } from "../mail/draft-sender";
import { emailListKey } from "../mail/message-view";
import { buildEmailSearchQuery } from "../mail/search";
import {
  customFolderPredicate,
  systemFolderPredicate,
  systemFolderTypes,
} from "./folder-model";
import * as mailboxDrafts from "./mailbox-drafts";
import * as mailboxFolders from "./mailbox-folders";
import * as senderSafety from "./mailbox-senders";
import { retentionDays } from "./retention";
import { conversations, drafts, emailReadStates, emails } from "./schema";
import type {
  ConversationCursorPosition,
  ConversationListItem,
  ConversationPage,
  FolderListItem,
  FolderListRow,
  MailFolder,
  MailboxContext,
} from "./support";
import { folderMembership, listEmailColumns, stringListJson } from "./support";

export function listConversations(
  m: MailboxContext,
  userId: string,
  folderId: string,
  limit: number,
  cursor: ConversationCursorPosition | null,
  search: string | undefined,
  unreadOnly = false,
  draftSenders?: DraftSenders
) {
  if (folderId === DRAFTS_FOLDER_ID) {
    return {
      items: [],
      ...(unreadOnly
        ? { drafts: [], next: null }
        : mailboxDrafts.searchDrafts(
            m,
            userId,
            limit,
            cursor,
            search,
            draftSenders
          )),
      version: m.version(),
    } satisfies ConversationPage;
  }

  const folder = mailboxFolders.getFolder(m, folderId);

  if (!folder) return null;
  const membership = folderMembership(folder);
  const searchQuery = search ? buildEmailSearchQuery(search) : undefined;

  if (search && !searchQuery) {
    return {
      items: [],
      drafts: [],
      next: null,
      version: m.version(),
    } satisfies ConversationPage;
  }

  const inThread = eq(emails.conversationId, conversations.id);

  const unread = and(
    inThread,
    eq(emails.direction, "incoming"),
    notExists(
      m.db
        .select({ id: emailReadStates.emailId })
        .from(emailReadStates)
        .where(
          and(
            eq(emailReadStates.emailId, emails.id),
            eq(emailReadStates.userId, userId)
          )
        )
    )
  );

  const cursorDate = cursor && new Date(cursor.timelineAt);

  // A later reply often repeats the original verbatim. Prefer a match that
  // satisfies the whole search without its quote, with the usual rowid tie-break.
  const directQuery = `-quoted : (${searchQuery})`;

  const where = and(
    membership,
    unreadOnly
      ? exists(m.db.select({ id: emails.id }).from(emails).where(unread))
      : undefined,
    cursor && cursorDate
      ? or(
          lt(conversations.timelineAt, cursorDate),
          and(
            eq(conversations.timelineAt, cursorDate),
            lt(conversations.latestEmailId, cursor.emailId)
          )
        )
      : undefined
  );

  const order = [
    desc(conversations.timelineAt),
    desc(conversations.latestEmailId),
  ];

  // Restrict matching emails to the folder and cursor before grouping them.
  // Only the visible conversations need snippets.
  const searchPage = searchQuery
    ? m.db
        .select({
          conversationId: conversations.id,
          anyHit: sql<number>`max(email_search.rowid)`.as("any_hit"),
          directHit: sql<
            number | null
          >`max(email_search.rowid) filter (where email_search.rowid in (
            select rowid from email_search where email_search match ${directQuery}
          ))`.as("direct_hit"),
        })
        .from(sql`email_search`)
        .innerJoin(
          conversations,
          sql`${conversations.id} = email_search.conversation_id`
        )
        .where(and(sql`email_search match ${searchQuery}`, where))
        // The latest email belongs to just one thread. Group in page order so
        // SQLite can stop aggregating once it has a full page.
        .groupBy(conversations.timelineAt, conversations.latestEmailId)
        .orderBy(...order)
        .limit(limit + 1)
        .as("search_page")
    : null;

  const listing = m.db
    .select({
      emailId: conversations.latestEmailId,
      ...(searchPage && {
        matchId: sql<string>`email_search.email_id`,
        needsQuote: sql<number>`${searchPage.directHit} is null`,
        snippet: sql<string>`snippet(email_search, case when ${searchPage.directHit} is null then 7 else -1 end, '', '', '…', 18)`,
      }),
      timelineAt: conversations.timelineAt,
      hasIncoming: conversations.hasIncoming,
      hasOutgoing: conversations.hasOutgoing,
      mailboxState: conversations.mailboxState,
      folderId: conversations.folderId,
      messageCount: m.db.$count(emails, inThread),
      unreadCount: m.db.$count(emails, unread),
    })
    .from(conversations);

  const matched = searchPage
    ? listing
        .innerJoin(searchPage, eq(searchPage.conversationId, conversations.id))
        .innerJoin(
          sql`email_search`,
          sql`email_search.rowid = coalesce(${searchPage.directHit}, ${searchPage.anyHit})
          and email_search match case when ${searchPage.directHit} is null then ${searchQuery} else ${directQuery} end`
        )
    : listing.where(where);

  const rows = matched
    .orderBy(...order)
    .limit(limit + 1)
    .all();

  const pageRows = rows.slice(0, limit);
  const emailIds = pageRows.map((row) => row.emailId);

  const emailRows = emailIds.length
    ? m.db
        .select(listEmailColumns)
        .from(emails)
        .where(inArray(emails.id, emailIds))
        .all()
    : [];

  const emailsById = new Map(emailRows.map((email) => [email.id, email]));

  const replyDrafts = new Set(
    emailRows.length
      ? m.db
          .select({ conversationId: drafts.conversationId })
          .from(drafts)
          .where(
            and(
              eq(drafts.userId, userId),
              eq(drafts.kind, "reply"),
              inArray(
                drafts.conversationId,
                emailRows.map((email) => email.conversationId)
              )
            )
          )
          .all()
          .map((row) => row.conversationId)
      : []
  );

  // Names for the rows your own message is the latest of: its recipients
  // are addresses, so they take the names their own mail gave.
  const named = emailRows.filter((email) => email.direction === "outgoing");
  const senderNames = new Map<string, Record<string, string>>();

  if (named.length) {
    const address = sql<string>`lower(json_extract(${emails.fromJson}, '$[0].address'))`;
    const name = sql<string>`trim(json_extract(${emails.fromJson}, '$[0].name'))`;

    const nameRows = m.db
      .select({ conversationId: emails.conversationId, address, name })
      .from(emails)
      .where(
        and(
          inJsonList(
            emails.conversationId,
            named.map((email) => email.conversationId)
          ),
          eq(emails.direction, "incoming"),
          sql`${name} <> ''`
        )
      )
      .groupBy(emails.conversationId, address)
      .all();

    for (const row of nameRows) {
      const names = senderNames.get(row.conversationId) ?? {};
      names[row.address] = row.name;
      senderNames.set(row.conversationId, names);
    }
  }

  const items = pageRows.flatMap((row) => {
    const email = emailsById.get(row.emailId);

    return email
      ? [
          {
            email,
            searchMatch: row.matchId
              ? {
                  id: row.matchId,
                  snippet: row.snippet ?? "",
                  quoted: Boolean(row.needsQuote),
                }
              : null,
            messageCount: row.messageCount,
            unreadCount: row.unreadCount,
            hasIncoming: row.hasIncoming,
            hasOutgoing: row.hasOutgoing,
            mailboxState: row.mailboxState,
            folderId: row.folderId,
            hasDraft: replyDrafts.has(email.conversationId),
            senderNames: senderNames.get(email.conversationId) ?? {},
          } satisfies ConversationListItem,
        ]
      : [];
  });

  const last = pageRows.at(-1);

  return {
    items,
    drafts: [],
    next:
      rows.length > limit && last
        ? { timelineAt: last.timelineAt.getTime(), emailId: last.emailId }
        : null,
    version: m.version(),
  } satisfies ConversationPage;
}

export function getConversation(m: MailboxContext, conversationId: string) {
  return m.db
    .select()
    .from(emails)
    .where(eq(emails.conversationId, conversationId))
    .orderBy(asc(emails.timelineAt), asc(emails.id))
    .all();
}

export function getConversationSnapshot(
  m: MailboxContext,
  conversationId: string
) {
  const conversation = m.db
    .select({
      mailboxState: conversations.mailboxState,
      folderId: conversations.folderId,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .all()[0];

  if (!conversation) return null;

  return {
    mailboxState: conversation.mailboxState,
    folderId: conversation.folderId,
    messages: getConversation(m, conversationId),
    readStates: m.db
      .select({
        emailId: emailReadStates.emailId,
        userId: emailReadStates.userId,
        readAt: emailReadStates.readAt,
      })
      .from(emailReadStates)
      .innerJoin(emails, eq(emailReadStates.emailId, emails.id))
      .where(eq(emails.conversationId, conversationId))
      .orderBy(asc(emailReadStates.readAt))
      .all(),
  };
}

export function getConversationPageSnapshot(
  m: MailboxContext,
  conversationId: string,
  userId: string,
  limit: number,
  cursor: ConversationCursorPosition | null,
  matchId?: string
) {
  const conversation = m.db
    .select({
      mailboxState: conversations.mailboxState,
      folderId: conversations.folderId,
      hasIncoming: conversations.hasIncoming,
      hasOutgoing: conversations.hasOutgoing,
    })
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .all()[0];

  if (!conversation) return null;

  const pageLimit = Math.max(1, Math.min(limit, 25));
  const cursorDate = cursor ? new Date(cursor.timelineAt) : null;

  const predicate =
    cursor && cursorDate
      ? and(
          eq(emails.conversationId, conversationId),
          or(
            lt(emails.timelineAt, cursorDate),
            and(
              eq(emails.timelineAt, cursorDate),
              lt(emails.id, cursor.emailId)
            )
          )
        )
      : eq(emails.conversationId, conversationId);

  const descending = m.db
    .select()
    .from(emails)
    .where(predicate)
    .orderBy(desc(emails.timelineAt), desc(emails.id))
    .limit(pageLimit + 1)
    .all();

  const page = descending.slice(0, pageLimit);
  const oldest = page.at(-1);

  // A search hit can predate the first page. Include just that message in
  // the same read, leaving the page boundary at its original position.
  const olderMatch =
    matchId &&
    !cursor &&
    descending.length > pageLimit &&
    !page.some((email) => email.id === matchId)
      ? m.db
          .select()
          .from(emails)
          .where(
            and(
              eq(emails.id, matchId),
              eq(emails.conversationId, conversationId)
            )
          )
          .get()
      : undefined;

  if (olderMatch) page.push(olderMatch);
  const messageIds = page.map((email) => email.id);

  const [counts] = m.db
    .select({
      messageCount: count(),
      unreadCount: sql<number>`count(*) filter (where ${emails.direction} = 'incoming' and ${emailReadStates.emailId} is null)`,
    })
    .from(emails)
    .leftJoin(
      emailReadStates,
      and(
        eq(emailReadStates.emailId, emails.id),
        eq(emailReadStates.userId, userId)
      )
    )
    .where(eq(emails.conversationId, conversationId))
    .all();

  return {
    mailboxState: conversation.mailboxState,
    folderId: conversation.folderId,
    hasIncoming: conversation.hasIncoming,
    hasOutgoing: conversation.hasOutgoing,
    messageCount: counts.messageCount,
    unreadCount: counts.unreadCount,
    pinnedMessageId: olderMatch?.id ?? null,
    messages: page.reverse(),
    next:
      descending.length > pageLimit && oldest
        ? { timelineAt: oldest.timelineAt.getTime(), emailId: oldest.id }
        : null,
    readStates: messageIds.length
      ? m.db
          .select({
            emailId: emailReadStates.emailId,
            userId: emailReadStates.userId,
            readAt: emailReadStates.readAt,
          })
          .from(emailReadStates)
          .where(inArray(emailReadStates.emailId, messageIds))
          .orderBy(asc(emailReadStates.readAt))
          .all()
      : [],
  };
}

/**
 * Everything the reader needs from this mailbox in one call: a page of the
 * conversation with read states, plus sender history and block, trust and
 * unsubscribe state for its incoming senders.
 */
export function getConversationView(
  m: MailboxContext,
  conversationId: string,
  userId: string,
  limit: number,
  cursor: ConversationCursorPosition | null,
  includeReplyDraft: boolean,
  matchId?: string
) {
  const snapshot = getConversationPageSnapshot(
    m,
    conversationId,
    userId,
    limit,
    cursor,
    matchId
  );

  if (!snapshot) return null;

  const replyDraft =
    includeReplyDraft && !cursor
      ? (m.db
          .select()
          .from(drafts)
          .where(
            and(
              eq(drafts.userId, userId),
              eq(drafts.kind, "reply"),
              eq(drafts.conversationId, conversationId)
            )
          )
          .get() ?? null)
      : null;

  // Older pages stay lazy. Only the saved reply's parent is needed by the editor.
  const sourceId = replyDraft?.sourceEmailId;

  const source =
    sourceId && !snapshot.messages.some((message) => message.id === sourceId)
      ? m.getEmail(sourceId)
      : null;

  const replyDraftSource =
    source?.conversationId === conversationId ? source : null;

  const incoming = (
    replyDraftSource
      ? [...snapshot.messages, replyDraftSource]
      : snapshot.messages
  ).filter((message) => message.direction === "incoming");

  const senderAddresses = incoming.flatMap((message) =>
    message.fromJson[0] ? [message.fromJson[0].address] : []
  );

  return {
    ...snapshot,
    replyDraft,
    replyDraftSource,
    history: senderSafety.getSenderHistory(m, senderAddresses),
    safety: senderSafety.getMessageSafetyContext(
      m,
      // Envelope senders too: a block on either holds a message back.
      [
        ...senderAddresses,
        ...incoming.flatMap((message) => message.envelopeFrom ?? []),
      ],
      incoming.flatMap((message) => emailListKey(message) ?? [])
    ),
    version: m.version(),
  };
}

/** One message with its sender's history and safety state, for re-deriving its security summary. */
export function getMessageSenderView(m: MailboxContext, emailId: string) {
  const email = m.getEmail(emailId);

  if (!email) return null;

  const sender =
    email.direction === "incoming" ? email.fromJson[0]?.address : undefined;

  const senderAddresses = sender ? [sender] : [];
  const listKey = emailListKey(email);

  return {
    email,
    history: senderSafety.getSenderHistory(m, senderAddresses),
    safety: senderSafety.getMessageSafetyContext(
      m,
      // Its envelope sender too: a block on either holds it back.
      sender && email.envelopeFrom
        ? [sender, email.envelopeFrom]
        : senderAddresses,
      listKey ? [listKey] : []
    ),
  };
}

export function getAttachment(
  m: MailboxContext,
  emailId: string,
  attachmentId: string
) {
  return (
    emailAttachments(m, emailId).find((file) => file.id === attachmentId) ??
    null
  );
}

export function emailAttachments(m: MailboxContext, emailId: string) {
  return (
    m.db
      .select({ files: emails.attachmentsJson })
      .from(emails)
      .where(eq(emails.id, emailId))
      .get()?.files ?? []
  );
}

// Each placement group can count towards several folders (e.g. Inbox, Sent
// and a custom folder). Apply the same membership rules as the message list.
const systemMembership = systemFolderTypes
  .map(
    (type) => `(folder.id = '${type}' and ${systemFolderPredicate(type, "p")})`
  )
  .join(" or ");

export function listFolders(m: MailboxContext, userId: string) {
  const system = mailboxFolders.systemFolders(m);

  const rows = m.state.storage.sql
    .exec<FolderListRow>(
      `
    with folder_rows(id, name, kind, system_type, sort_order) as (
      select
        json_extract(value, '$.id'),
        json_extract(value, '$.name'),
        'system',
        json_extract(value, '$.systemType'),
        json_extract(value, '$.sortOrder')
      from json_each(?)
      union all
      select id, name, 'custom', null, sort_order
      from folders
    ),
    placements as (
      select c.mailbox_state, c.folder_id, c.has_incoming, c.has_outgoing,
        count(distinct c.id) as total_count,
        count(message.id) - count(read_state.email_id) as unread_count
      from conversations c
      left join emails message
        on message.conversation_id = c.id and message.direction = 'incoming'
      left join email_read_states read_state
        on read_state.user_id = ? and read_state.email_id = message.id
      group by c.mailbox_state, c.folder_id, c.has_incoming, c.has_outgoing
    ),
    counts as (
      select folder.id, folder.kind, sum(total_count) as total_count, sum(unread_count) as unread_count
      from folder_rows folder join placements p on ${systemMembership}
      where folder.kind = 'system'
      group by folder.id
      union all
      select p.folder_id, 'custom', sum(total_count), sum(unread_count)
      from placements p where p.folder_id is not null and ${customFolderPredicate("p")}
      group by p.folder_id
    )
    select folder.*, coalesce(counts.total_count, 0) as total_count,
      coalesce(counts.unread_count, 0) as unread_count
    from folder_rows folder left join counts using (id, kind)
  `,
      JSON.stringify(system),
      userId
    )
    .toArray();

  const sent = system.find((folder) => folder.id === "sent");

  const [draftCount] = m.db
    .select({ value: sql<number>`count(*)` })
    .from(drafts)
    .where(eq(drafts.userId, userId))
    .all();

  return sortFolders([
    ...rows.map(
      (row) =>
        ({
          id: row.id,
          name: row.name,
          kind: row.kind,
          systemType: row.system_type,
          sortOrder: Number(row.sort_order),
          totalCount: Number(row.total_count),
          unreadCount: Number(row.unread_count),
        }) satisfies FolderListItem
    ),
    {
      id: DRAFTS_FOLDER_ID,
      name: "Drafts",
      kind: "system",
      systemType: DRAFTS_FOLDER_ID,
      // Folder positions are steps of 10 apart, so this is right after Sent.
      sortOrder: (sent?.sortOrder ?? 0) + 1,
      totalCount: Number(draftCount?.value ?? 0),
      unreadCount: 0,
    } satisfies FolderListItem,
  ]);
}

/**
 * What the mail screen shows first, in one call: the folders and the first
 * page of `folderId` (null for no such folder).
 */
export function startupView(
  m: MailboxContext,
  userId: string,
  folderId: string,
  limit: number,
  draftSenders?: DraftSenders
) {
  return {
    folders: folderView(m, userId),
    conversations: listConversations(
      m,
      userId,
      folderId,
      limit,
      null,
      undefined,
      false,
      draftSenders
    ),
  };
}

/** `listFolders` with the change counter it reflects. */
export function folderView(m: MailboxContext, userId: string) {
  return {
    folders: listFolders(m, userId),
    version: m.version(),
    retention: retentionDays(m.env),
  };
}

export function getFolderCounts(
  m: MailboxContext,
  userId: string,
  folderId: string
) {
  const folder = mailboxFolders.getFolder(m, folderId);

  return folder ? countFolder(m, userId, folder) : null;
}

export function countFolder(
  m: MailboxContext,
  userId: string,
  folder: MailFolder
) {
  const [counts] = m.db
    .select({
      totalCount: countDistinct(conversations.id),
      unreadCount: sql<number>`count(${emails.id}) - count(${emailReadStates.emailId})`,
    })
    .from(conversations)
    .leftJoin(
      emails,
      and(
        eq(emails.conversationId, conversations.id),
        eq(emails.direction, "incoming")
      )
    )
    .leftJoin(
      emailReadStates,
      and(
        eq(emailReadStates.emailId, emails.id),
        eq(emailReadStates.userId, userId)
      )
    )
    .where(folderMembership(folder))
    .all();

  return counts;
}

function writeReadStates(
  m: MailboxContext,
  userId: string,
  read: string[],
  unread: string[]
) {
  if (!read.length && !unread.length) return;
  const { sql: storage } = m.state.storage;
  m.state.storage.transactionSync(() => {
    if (read.length) {
      storage.exec(
        `insert into email_read_states (user_id, email_id, read_at)
         select ?, cast(value as text), ? from json_each(?)
         where true
         on conflict (user_id, email_id) do update set read_at = excluded.read_at`,
        userId,
        Date.now(),
        stringListJson(read)
      );
    }

    if (unread.length) {
      storage.exec(
        `delete from email_read_states
         where user_id = ? and email_id in (select cast(value as text) from json_each(?))`,
        userId,
        stringListJson(unread)
      );
    }
  });
  void m.announce();
}

/**
 * The one way people's read state changes: each message read or unread
 * for `userId`, then one announcement. The ids not here, and the version
 * the change started from and the one after it (a change counts more than
 * one step, so the client can't work them out).
 */
export function setReadStates(
  m: MailboxContext,
  userId: string,
  changes: readonly { emailId: string; isRead: boolean }[]
) {
  const previousVersion = m.version();

  const here = new Set(
    changes.length
      ? m.db
          .select({ id: emails.id })
          .from(emails)
          .where(
            inJsonList(
              emails.id,
              changes.map((change) => change.emailId)
            )
          )
          .all()
          .map((row) => row.id)
      : []
  );

  const read: string[] = [];
  const unread: string[] = [];
  const notFound: string[] = [];

  for (const { emailId, isRead } of changes) {
    if (!here.has(emailId)) notFound.push(emailId);
    else if (isRead) read.push(emailId);
    else unread.push(emailId);
  }

  writeReadStates(m, userId, read, unread);

  return { previousVersion, version: m.version(), notFound };
}

/** Sets one person's read state; the change counter after it, or false for no such message. */
export function setMessageRead(
  m: MailboxContext,
  userId: string,
  emailId: string,
  isRead: boolean
) {
  const { previousVersion, version, notFound } = setReadStates(m, userId, [
    { emailId, isRead },
  ]);

  return notFound.length ? false : { previousVersion, version };
}

/**
 * Marks conversations read (every received message) or unread (the newest
 * received one) for one person; how many it marked.
 */
export function bulkSetConversationRead(
  m: MailboxContext,
  userId: string,
  conversationIds: string[],
  isRead: boolean
) {
  const candidates = [...new Set(conversationIds)];

  if (!candidates.length) return 0;

  const newer = alias(emails, "newer");

  const rows = m.db
    .select({ id: emails.id, conversationId: emails.conversationId })
    .from(emails)
    .innerJoin(conversations, eq(conversations.id, emails.conversationId))
    .where(
      and(
        inJsonList(conversations.id, candidates),
        eq(conversations.hasIncoming, true),
        eq(emails.direction, "incoming"),
        isRead
          ? undefined
          : notExists(
              m.db
                .select({ id: newer.id })
                .from(newer)
                .where(
                  and(
                    eq(newer.conversationId, emails.conversationId),
                    eq(newer.direction, "incoming"),
                    or(
                      gt(newer.timelineAt, emails.timelineAt),
                      and(
                        eq(newer.timelineAt, emails.timelineAt),
                        gt(newer.id, emails.id)
                      )
                    )
                  )
                )
            )
      )
    )
    .all();

  if (!rows.length) return 0;
  const ids = rows.map((row) => row.id);
  writeReadStates(m, userId, isRead ? ids : [], isRead ? [] : ids);

  return new Set(rows.map((row) => row.conversationId)).size;
}
