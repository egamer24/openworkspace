import { inJsonList } from "@open-workspace/core/module";
import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { z } from "zod";

import { EMAIL_MAILBOXES_SQL, IDS, filteredEmails } from "./jmap-query-filter";
import type { EmailQueryInput } from "./jmap-query-filter";
import { drafts, conversations, emails, emailReadStates } from "./schema";
import type { MailboxContext, MailboxDatabase } from "./support";

/**
 * JMAP views over a mailbox's SQLite store (RFC 8621). A JMAP Mailbox is a
 * system folder or a custom folder. An email is in each the app shows it
 * in: a custom folder is a label inside the Inbox, as in the app, so
 * received mail in one is in Inbox and that folder; sent mail is in Sent
 * and, archived or in Spam, there too.
 */

export { EMAIL_MAILBOXES_SQL };

export type { JmapEmailFilter } from "./jmap-query-filter";

export function queryEmails(
  m: MailboxContext,
  input: EmailQueryInput & {
    calculateTotal: boolean;
    position: number;
    limit: number;
    anchor: string | null;
    anchorOffset: number;
  }
) {
  const { matches, order, params } = filteredEmails(m.db, input);
  const { sql } = m.state.storage;

  const count = () =>
    sql
      .exec<{ total: number }>(`select count(*) as total ${matches}`, ...params)
      .one().total;

  let { position } = input;
  let total: number | undefined;

  if (input.anchor !== null) {
    // Rank after filtering and collapsing, in the same order used to return the page.
    const anchor = sql
      .exec<{ idx: number }>(
        `select idx from (select id, row_number() over (${order}) - 1 as idx ${matches}) where id = ?`,
        ...params,
        input.anchor
      )
      .toArray()[0];

    if (!anchor) return null;
    position = Math.max(0, anchor.idx + input.anchorOffset);
  } else if (position < 0) {
    total = count();
    position = Math.max(0, total + position);
  }

  const includeCount = input.calculateTotal && total === undefined;

  const rows = input.limit
    ? sql
        .exec<{ id: string; total?: number }>(
          `select id${includeCount ? ", count(*) over () as total" : ""} ${matches} ${order} limit ? offset ?`,
          ...params,
          input.limit,
          position
        )
        .toArray()
    : [];

  return {
    position,
    ids: rows.map((row) => row.id),
    total: input.calculateTotal ? (total ?? rows[0]?.total ?? count()) : null,
  };
}

/** Count the filtered list, including any thread collapse, without loading its rows. */
export function countQueryEmails(m: MailboxContext, input: EmailQueryInput) {
  const { matches, params } = filteredEmails(m.db, input);
  const { sql } = m.state.storage;

  return sql
    .exec<{ total: number }>(`select count(*) as total ${matches}`, ...params)
    .one().total;
}

/** Rank the full query first, then return only changed entries at their current positions. */
export function queryChangedEmails(
  m: MailboxContext,
  input: EmailQueryInput & { calculateTotal: boolean },
  changed: ReadonlySet<string>,
  threads: ReadonlySet<string>
) {
  const { matches, order, params } = filteredEmails(m.db, input);
  const { sql } = m.state.storage;

  const rows = sql
    .exec<{ id: string; idx: number; total?: number }>(
      `select * from (
       select id, conversation_id, row_number() over (${order}) - 1 as idx
         ${input.calculateTotal ? ", count(*) over () as total" : ""}
       ${matches}
     ) where id in ${IDS} ${threads.size ? `or conversation_id in ${IDS}` : ""}
     order by idx`,
      ...params,
      JSON.stringify([...changed]),
      ...(threads.size ? [JSON.stringify([...threads])] : [])
    )
    .toArray();

  return {
    added: rows.map(({ id, idx }) => ({ id, index: idx })),
    // When all changes left the list, no ranked row carries its total.
    total: input.calculateTotal
      ? (rows[0]?.total ??
        sql
          .exec<{ total: number }>(
            `select count(*) as total ${matches}`,
            ...params
          )
          .one().total)
      : null,
  };
}

/** For each email: its JMAP Mailboxes, whether it was sent here, and whether this user has read it. */
export function emailPlacement(
  db: MailboxDatabase,
  userId: string,
  ids: string[]
) {
  const e = alias(emails, "e");
  const c = alias(conversations, "c");

  const rows = ids.length
    ? db
        .select({
          id: e.id,
          conversationId: e.conversationId,
          direction: e.direction,
          mailboxes: query<string>`${query.raw(EMAIL_MAILBOXES_SQL)}`,
          readId: emailReadStates.emailId,
        })
        .from(e)
        .innerJoin(c, eq(c.id, e.conversationId))
        .leftJoin(
          emailReadStates,
          and(
            eq(emailReadStates.emailId, e.id),
            eq(emailReadStates.userId, userId)
          )
        )
        .where(inJsonList(e.id, ids))
        .all()
    : [];

  return new Map(
    rows.map((row) => [
      row.id,
      {
        conversationId: row.conversationId,
        mailboxIds: mailboxIdList.parse(JSON.parse(row.mailboxes)),
        sent: row.direction === "outgoing",
        seen: row.direction === "outgoing" || row.readId !== null,
      },
    ])
  );
}

const mailboxIdList = z.array(z.string());

/**
 * The emails of each thread, oldest first. A draft of `userId` is a thread
 * of its own, as its `threadId` says.
 */
export function threadEmails(
  m: MailboxContext,
  threadIds: string[],
  userId: string
) {
  const threads = new Map<string, string[]>();

  if (!threadIds.length) return threads;

  for (const row of m.db
    .select({ id: drafts.id })
    .from(drafts)
    .where(and(eq(drafts.userId, userId), inJsonList(drafts.id, threadIds)))
    .all()) {
    threads.set(row.id, [row.id]);
  }

  for (const row of m.db
    .select({ id: emails.id, conversationId: emails.conversationId })
    .from(emails)
    .where(inJsonList(emails.conversationId, threadIds))
    .orderBy(emails.timelineAt, emails.id)
    .all()) {
    const messages = threads.get(row.conversationId);

    if (messages) messages.push(row.id);
    else threads.set(row.conversationId, [row.id]);
  }

  return threads;
}
