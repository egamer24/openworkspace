import { and, eq, gt, isNull, lte, max, min, or } from "drizzle-orm";

import { jmapChanges as log } from "./schema";
import type { MailboxContext, MailboxDatabase } from "./support";

/** The newest change's number in the change log (jmap_changes), or 0. */
export function currentSeq(db: MailboxDatabase) {
  return (
    db
      .select({ seq: max(log.seq) })
      .from(log)
      .get()?.seq ?? 0
  );
}

/**
 * The mailbox's JMAP state: `c` and the change log's newest entry. The
 * letter names this format, so a state any other way of counting gave (0.4's
 * plain counter) never reads as a position in the log: the client gets
 * cannotCalculateChanges and resyncs instead of missing changes.
 */
export function stateOf(seq: number) {
  return `c${seq}`;
}

export function jmapState(db: MailboxDatabase) {
  return stateOf(currentSeq(db));
}

/**
 * Moves the state on for a change no trigger records (the log's triggers
 * cover what JMAP shows), so streams and push see something happened.
 */
export function bumpJmapState(db: MailboxDatabase) {
  db.insert(log).values({ type: "State", id: "", kind: "updated" }).run();
}

export type JmapChangeType = "Email" | "Thread" | "Mailbox";

export type JmapChanges = {
  oldState: string;
  newState: string;
  hasMoreChanges: boolean;
  created: string[];
  updated: string[];
  destroyed: string[];
  /** Mailbox only: an email changed, so mailbox counts may have too. */
  emailsChanged: boolean;
};

/**
 * The change log position a JMAP state names, if this log can answer from
 * it: a `c<seq>` state, not newer than the log, not older than its oldest
 * kept entry.
 */
export function stateSeq(db: MailboxDatabase, state: string, current: number) {
  const match = /^c(\d+)$/u.exec(state);

  if (!match) return null;
  const since = Number(match[1]);

  const oldest =
    db
      .select({ seq: min(log.seq) })
      .from(log)
      .get()?.seq ?? current + 1;

  return since > current || since < oldest - 1 ? null : since;
}

/**
 * The ids of `type` that changed in any way since `state`, as `userId` sees
 * them. The caller has already checked the state.
 */
export function changedSince(
  db: MailboxDatabase,
  type: JmapChangeType,
  since: number,
  userId: string
) {
  const rows = db
    .selectDistinct({ id: log.id })
    .from(log)
    .where(
      and(
        eq(log.type, type),
        gt(log.seq, since),
        or(isNull(log.userId), eq(log.userId, userId))
      )
    )
    .all();

  return new Set(rows.map((row) => row.id));
}

/**
 * Foo/changes from the change log: the objects of `type` created, updated
 * or destroyed since `sinceState`, as `userId` sees them (rows for another
 * person's drafts or read state are left out), at most `maxChanges` ids.
 * Null when `sinceState` can't be answered: not a state of this log, newer
 * than it, or older than its oldest kept entry.
 */
export function jmapChanges(
  m: MailboxContext,
  input: {
    type: JmapChangeType;
    sinceState: string;
    userId: string;
    maxChanges: number | null;
  }
) {
  const current = currentSeq(m.db);
  const since = stateSeq(m.db, input.sinceState, current);

  if (since === null) return null;

  // Iterate the native cursor so maxChanges can stop before materializing the journal.
  const rows = m.state.storage.sql.exec<{
    seq: number;
    id: string;
    kind: string;
  }>(
    `select seq, id, kind from jmap_changes
       where type = ? and seq > ? and (user_id is null or user_id = ?)
       order by seq`,
    input.type,
    since,
    input.userId
  );

  // Each id's first creation or destruction in range, and its last change:
  // whether it existed before and exists now decide created, updated or
  // destroyed. (Updates don't say: a conversation can be noted as updated
  // by its first email just before its own row is written.)
  const seen = new Map<string, { lifecycle: string | null; last: string }>();
  let newState = current;
  let hasMoreChanges = false;

  for (const row of rows) {
    const known = seen.get(row.id);

    if (!known && input.maxChanges !== null && seen.size >= input.maxChanges) {
      // Stop before this id; the next call goes on from here.
      newState = row.seq - 1;
      hasMoreChanges = true;
      break;
    }

    seen.set(row.id, {
      lifecycle: known?.lifecycle ?? (row.kind === "updated" ? null : row.kind),
      last: row.kind,
    });
  }

  const created: string[] = [];
  const updated: string[] = [];
  const destroyed: string[] = [];

  for (const [id, { lifecycle, last }] of seen) {
    const existedBefore = lifecycle !== "created";
    const existsNow = last !== "destroyed";

    if (existedBefore && existsNow) updated.push(id);
    else if (existsNow) created.push(id);
    else if (existedBefore) destroyed.push(id);
  }

  const emailsChanged =
    input.type === "Mailbox" &&
    Boolean(
      m.db
        .select({ seq: log.seq })
        .from(log)
        .where(
          and(
            eq(log.type, "Email"),
            gt(log.seq, since),
            lte(log.seq, newState),
            or(isNull(log.userId), eq(log.userId, input.userId))
          )
        )
        .limit(1)
        .get()
    );

  return {
    oldState: stateOf(since),
    newState: stateOf(newState),
    hasMoreChanges,
    created,
    updated,
    destroyed,
    emailsChanged,
  } satisfies JmapChanges;
}
