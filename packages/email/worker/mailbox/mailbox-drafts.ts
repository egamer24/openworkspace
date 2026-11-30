/** Each person's drafts in a mailbox, and the files they keep. */
import { isDeepStrictEqual } from "node:util";

import { and, desc, eq, getTableColumns, lt, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { draftSender } from "../mail/draft-sender";
import type { DraftSenders } from "../mail/draft-sender";
import { plainBody, readableDraftText } from "../mail/plain-body";
import { draftSearchMatcher } from "../mail/search";
import * as mailboxStorage from "./mailbox-storage";
import { drafts, emails } from "./schema";
import type { Draft } from "./schema";
import type {
  ConversationCursorPosition,
  DraftInput,
  SaveDraftResult,
  MailboxContext,
  MailboxDatabase,
} from "./support";
import { ALARM_WAKE_DELAY_MS, MAX_DRAFTS_PER_USER } from "./support";

// Read HTML for a listing only when the draft has no usable text alternative.
export const draftHtmlFallback = sql<
  string | null
>`case when trim(${drafts.bodyText}, char(9,10,11,12,13,32)) = '' then ${drafts.bodyHtml} end`;

export const draftReplyParent = and(
  eq(drafts.sourceEmailId, emails.id),
  ne(drafts.kind, "forward")
);

export const replySenderColumns = {
  direction: emails.direction,
  envelopeTo: emails.envelopeTo,
  fromJson: emails.fromJson,
  toJson: emails.toJson,
  ccJson: emails.ccJson,
  messageIdHeader: emails.messageIdHeader,
  transportState: emails.transportState,
};

export function draftForEditor(m: MailboxContext, userId: string, id: string) {
  return m.db
    .select({ draft: getTableColumns(drafts), parent: replySenderColumns })
    .from(drafts)
    .leftJoin(emails, draftReplyParent)
    .where(and(eq(drafts.id, id), eq(drafts.userId, userId)))
    .get();
}

/** The person's drafts in this mailbox, newest first. */
export function listDrafts(m: MailboxContext, userId: string) {
  return m.db
    .select()
    .from(drafts)
    .where(eq(drafts.userId, userId))
    .orderBy(desc(drafts.updatedAt))
    .all();
}

/** Both the web folder and JMAP search the same draft fields and reply parent. */
export function draftSearchRows(
  db: MailboxDatabase,
  userId: string,
  body: "search" | "preview" | "none",
  withParent: boolean,
  before?: SQL
) {
  const source = alias(emails, "forward_source");

  const query = db
    .select({
      id: drafts.id,
      kind: drafts.kind,
      conversationId: drafts.conversationId,
      to: drafts.to,
      cc: drafts.cc,
      bcc: drafts.bcc,
      replyTo: drafts.replyTo,
      subject: drafts.subject,
      updatedAt: drafts.updatedAt,
      version: drafts.version,
      ...(body !== "none" && {
        bodyText: drafts.bodyText,
        attachments: drafts.attachments,
        bodyHtml: draftHtmlFallback,
      }),
      ...(body === "search" && {
        forwarded: {
          preview: source.preview,
          bodyText: source.bodyText,
          quotedText: source.quotedText,
        },
      }),
      ...(withParent && { parent: replySenderColumns }),
    })
    .from(drafts)
    .where(and(eq(drafts.userId, userId), before))
    .$dynamic();

  if (withParent) query.leftJoin(emails, draftReplyParent);

  if (body === "search") {
    query.leftJoin(
      source,
      and(eq(drafts.kind, "forward"), eq(drafts.sourceEmailId, source.id))
    );
  }

  return query;
}

/** The same searchable fields in the web folder and JMAP. A forward's original
 * already has searchable text in SQLite, including its separately stored quote. */
export function draftSearchFields(
  row: Pick<Draft, "to" | "cc" | "bcc" | "replyTo" | "subject">,
  sender: DraftSenders["primary"] | undefined,
  body: string,
  forwarded?: {
    bodyText: string | null;
    quotedText: string | null;
    preview: string | null;
  } | null
) {
  const from = [sender?.displayName, sender?.address].join(" ");
  const to = row.to.join(" ");

  const text = [
    from,
    to,
    ...row.cc,
    ...row.bcc,
    row.replyTo,
    row.subject,
    body,
    forwarded?.bodyText || forwarded?.preview,
    forwarded?.quotedText,
  ].join(" ");

  return { from, to, subject: row.subject, text };
}

/** One page of the person's Drafts folder, newest first. */
export function searchDrafts(
  m: MailboxContext,
  userId: string,
  limit: number,
  cursor: ConversationCursorPosition | null,
  search: string | undefined,
  senders?: DraftSenders
) {
  const matches = search ? draftSearchMatcher(search) : null;
  const before = cursor && new Date(cursor.timelineAt);

  const query = draftSearchRows(
    m.db,
    userId,
    matches ? "search" : "preview",
    Boolean(senders?.aliases.length),
    cursor && before
      ? or(
          lt(drafts.updatedAt, before),
          and(eq(drafts.updatedAt, before), lt(drafts.id, cursor.emailId))
        )
      : undefined
  ).orderBy(desc(drafts.updatedAt), desc(drafts.id));

  // Search can skip drafts between two hits. Apply the page size after matching.
  const rows = matches ? query.all() : query.limit(limit + 1).all();
  const items = [];

  for (const {
    bodyText,
    bodyHtml,
    attachments,
    parent,
    forwarded,
    ...row
  } of rows) {
    const text = plainBody(readableDraftText(bodyText, attachments), bodyHtml);
    const sender = senders && draftSender(senders, parent);

    if (
      matches &&
      !matches(draftSearchFields(row, sender, text, forwarded).text)
    ) {
      continue;
    }

    items.push({
      ...row,
      sender,
      preview: text.replaceAll(/\s+/gu, " ").trim().slice(0, 200),
    });

    if (items.length > limit) break;
  }

  const page = items.slice(0, limit);
  const last = page.at(-1);

  return {
    drafts: page,
    next:
      items.length > limit && last
        ? { timelineAt: last.updatedAt.getTime(), emailId: last.id }
        : null,
  };
}

export function getDraft(m: MailboxContext, userId: string, id: string) {
  return (
    m.db
      .select()
      .from(drafts)
      .where(and(eq(drafts.userId, userId), eq(drafts.id, id)))
      .get() ?? null
  );
}

/**
 * Saves a draft if it is still at `expectedVersion` (0 for a new one). The
 * check and the write run without an await between them, so they can't
 * interleave with another save. Release copies the stored draft does not use.
 */
export async function saveDraft(
  m: MailboxContext,
  userId: string,
  input: DraftInput,
  expectedVersion: number,
  copiedKeys: string[] = []
) {
  const current = getDraft(m, userId, input.id);
  const result = writeDraft(m, userId, input, expectedVersion, current);
  const kept = result.status === "saved" ? result.draft : current;
  const keptKeys = new Set(kept?.attachments.map((file) => file.r2Key));

  await forgetDraftFiles(
    m,
    [
      ...copiedKeys,
      ...(current?.attachments.map((file) => file.r2Key) ?? []),
    ].filter((key) => !keptKeys.has(key))
  );

  // The previous PUT may have committed before its response was lost.
  // A replay acknowledges that exact revision without writing or announcing again.
  if (
    result.status === "conflict" &&
    current?.version === expectedVersion + 1
  ) {
    const {
      version: _version,
      updatedAt: _updatedAt,
      userId: _userId,
      ...stored
    } = current;

    if (isDeepStrictEqual(input, stored)) {
      return { status: "saved", draft: current } satisfies SaveDraftResult;
    }
  }

  if (result.status === "saved") {
    announceDrafts(m, !current);
  }

  return result;
}

/**
 * Tells clients the drafts changed. A new or deleted draft changes the
 * Drafts count and list, so web clients refresh; an autosave only tells
 * JMAP streams, without a push to phones every few seconds.
 */
export function announceDrafts(m: MailboxContext, listChanged: boolean) {
  if (listChanged) {
    void m.announce({ inboxChanged: false });

    return;
  }

  void m.announce({ web: false, push: false });
}

export function writeDraft(
  m: MailboxContext,
  userId: string,
  input: DraftInput,
  expectedVersion: number,
  current: Draft | null
) {
  if ((current?.version ?? 0) !== expectedVersion) {
    return { status: "conflict", draft: current } satisfies SaveDraftResult;
  }

  // Two reply boxes opened before the first save have different draft IDs.
  // The editor explicitly discards the previous reply before replacing it.
  if (input.kind === "reply" && input.conversationId) {
    const other = m.db
      .select()
      .from(drafts)
      .where(
        and(
          eq(drafts.userId, userId),
          eq(drafts.kind, "reply"),
          eq(drafts.conversationId, input.conversationId),
          ne(drafts.id, input.id)
        )
      )
      .get();

    if (other) {
      return { status: "conflict", draft: other } satisfies SaveDraftResult;
    }
  }

  if (!current) {
    const [count] = m.db
      .select({ value: sql<number>`count(*)` })
      .from(drafts)
      .where(eq(drafts.userId, userId))
      .all();

    if ((count?.value ?? 0) >= MAX_DRAFTS_PER_USER) {
      return { status: "limit" } satisfies SaveDraftResult;
    }
  }

  const draft: Draft = {
    ...input,
    userId,
    version: expectedVersion + 1,
    updatedAt: new Date(),
  };

  m.db
    .insert(drafts)
    .values(draft)
    .onConflictDoUpdate({ target: [drafts.userId, drafts.id], set: draft })
    .run();

  return { status: "saved", draft } satisfies SaveDraftResult;
}

/** Whether the person had a draft with this id; its files are queued for deletion. */
export async function deleteDraft(
  m: MailboxContext,
  userId: string,
  id: string,
  version?: number
) {
  const deleted = await discardMatchingDrafts(
    m,
    userId,
    eq(drafts.id, id),
    version === undefined ? undefined : eq(drafts.version, version)
  );

  return deleted.length > 0;
}

export function discardDrafts(
  m: MailboxContext,
  userId: string,
  selected: Pick<Draft, "id" | "version">[]
) {
  return discardMatchingDrafts(
    m,
    userId,
    sql`(${drafts.id}, ${drafts.version}) in (
    select json_extract(value, '$.id'), json_extract(value, '$.version') from json_each(${JSON.stringify(selected)})
  )`
  );
}

/** Discards every draft of the person in this mailbox; their files are queued for deletion. */
export function discardAllDrafts(m: MailboxContext, userId: string) {
  return discardMatchingDrafts(m, userId);
}

async function discardMatchingDrafts(
  m: MailboxContext,
  userId: string,
  ...conditions: (SQL | undefined)[]
) {
  const { discarded, queued } = m.db.transaction(() => {
    const deleted = m.db
      .delete(drafts)
      .where(and(eq(drafts.userId, userId), ...conditions))
      .returning({ id: drafts.id, attachments: drafts.attachments })
      .all();

    const keys = deleted.flatMap((row) =>
      row.attachments.map((file) => file.r2Key)
    );

    return {
      discarded: deleted.map((row) => row.id),
      queued: mailboxStorage.queueObjectDeletions(m, keys),
    };
  });

  if (queued) await m.scheduleAlarm(Date.now() + ALARM_WAKE_DELAY_MS);

  if (discarded.length) announceDrafts(m, true);

  return discarded;
}

/**
 * Queues draft files for deletion. The queue skips a key some draft still
 * holds, so a save racing this one can't lose its file.
 */
export async function forgetDraftFiles(
  m: MailboxContext,
  objectKeys: string[]
) {
  await mailboxStorage.forgetObjects(m, objectKeys);
}
