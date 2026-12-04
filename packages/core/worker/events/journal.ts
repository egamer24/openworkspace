import { and, asc, eq, gt, gte, lt, lte, max, min, sql } from "drizzle-orm";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import type { WebhookEventSource } from "../db/json";
import { eventJournal, eventJournalPruned } from "../db/schema";
import type { JsonObject } from "../lib/json";
import { offeredEvent } from "./catalog";
import { EventError } from "./errors";
import { pokeEventHub } from "./hub";

/** How long the journal keeps an event: how far back a cursor can resume. */
const JOURNAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Rows read per journal query. */
const PAGE_ROWS = 100;

/** Rows one scan reads at most before it reports more to come. */
const SCAN_ROWS = 500;

export type JournalRow = typeof eventJournal.$inferSelect;

/** A cursor a client sent back; null for "from now". */
export function parseCursor(cursor: string | null | undefined) {
  if (cursor === null || cursor === undefined) return null;

  if (!/^\d{1,15}$/u.test(cursor)) {
    throw new EventError("InvalidParams", { reason: "Unknown cursor" });
  }

  return Number(cursor);
}

/**
 * The last `eventType` event cleanup removed: a cursor before it missed
 * events of that type. Other types' cleanup leaves it be.
 */
export async function prunedThrough(db: Database, eventType: string) {
  const [row] = await db
    .select({ seq: eventJournalPruned.throughSeq })
    .from(eventJournalPruned)
    .where(eq(eventJournalPruned.eventType, eventType))
    .limit(1);

  return row?.seq ?? 0;
}

/** The latest journal position, including events cleanup removed. */
export async function journalHead(db: Database) {
  const [[latest], [pruned]] = await Promise.all([
    db.select({ seq: max(eventJournal.seq) }).from(eventJournal),
    db
      .select({ seq: max(eventJournalPruned.throughSeq) })
      .from(eventJournalPruned),
  ]);

  return Math.max(latest?.seq ?? 0, pruned?.seq ?? 0);
}

/**
 * Where a subscription to `eventType` starts: now for no cursor, else the
 * cursor, moved past events the journal no longer has or older than
 * `maxAgeMs`. `truncated` says events after the cursor are skipped.
 */
export async function startPosition(
  db: Database,
  input: { eventType: string; cursor: number | null; maxAgeMs?: number }
) {
  const [head, pruned] = await Promise.all([
    journalHead(db),
    prunedThrough(db, input.eventType),
  ]);

  if (input.cursor === null) return { position: head, truncated: false };

  // A cursor ahead of the journal is from another life of the workspace.
  if (input.cursor > head) return { position: head, truncated: true };

  let position = input.cursor;
  let truncated = false;

  if (position < pruned) {
    position = pruned;
    truncated = true;
  }

  if (input.maxAgeMs !== undefined) {
    // Both reads stop at the head read above: an event journaled while they
    // run is newer than anything they skip, and is read after `position`.
    const inRange = and(
      eq(eventJournal.eventType, input.eventType),
      gt(eventJournal.seq, position),
      lte(eventJournal.seq, head)
    );

    const cutoff = new Date(Date.now() - input.maxAgeMs);

    // Events are journaled late at times (a retried dispatch), so the
    // journal is not in occurredAt order: it skips to just before the first
    // fresh event, and only the older ones before it.
    const [fresh] = await db
      .select({ seq: min(eventJournal.seq) })
      .from(eventJournal)
      .where(and(inRange, gte(eventJournal.occurredAt, cutoff)));

    const [older] = await db
      .select({ seq: max(eventJournal.seq) })
      .from(eventJournal)
      .where(
        and(inRange, ...(fresh?.seq ? [lt(eventJournal.seq, fresh.seq)] : []))
      );

    if (older?.seq) {
      position = older.seq;
      truncated = true;
    }
  }

  return { position, truncated };
}

/**
 * The `eventType` events after `after` that `matches` takes, oldest first,
 * up to `maxEvents`. `position` is how far the journal was read: the last
 * event returned when the cap was hit, else the head. `hasMore` says
 * another scan may find more right away.
 */
export async function scanJournal(
  db: Database,
  input: {
    eventType: string;
    after: number;
    maxEvents: number;
    matches: (row: JournalRow) => boolean;
  }
) {
  const head = await journalHead(db);
  const events: JournalRow[] = [];

  const page = async (
    position: number,
    read: number
  ): Promise<{ position: number; hasMore: boolean }> => {
    if (read >= SCAN_ROWS) return { position, hasMore: true };

    const rows = await db
      .select()
      .from(eventJournal)
      .where(
        and(
          eq(eventJournal.eventType, input.eventType),
          gt(eventJournal.seq, position),
          lte(eventJournal.seq, head)
        )
      )
      .orderBy(asc(eventJournal.seq))
      .limit(PAGE_ROWS);

    for (const row of rows) {
      if (input.matches(row)) {
        events.push(row);

        if (events.length >= input.maxEvents) {
          return { position: row.seq, hasMore: row.seq < head };
        }
      }
    }

    if (rows.length < PAGE_ROWS) return { position: head, hasMore: false };

    return page(rows.at(-1)?.seq ?? head, read + rows.length);
  };

  return { events, ...(await page(input.after, 0)) };
}

/** An event as a client gets it (an `EventOccurrence`); push and webhook carry its cursor. */
export function occurrence(row: JournalRow, cursor?: string) {
  const event: JsonObject = {
    eventId: row.eventId,
    name: row.eventType,
    timestamp: row.occurredAt.toISOString(),
    data: row.data,
  };

  if (cursor !== undefined) event.cursor = cursor;

  return event;
}

/**
 * Adds a webhook event to the journal, with the payload MCP clients get,
 * if they may subscribe to it, and wakes the push streams. Answers the
 * event's type and resource once it is in the journal (a retried dispatch
 * finds it there already), null when it is not for MCP clients.
 */
export async function journalEvent(
  env: Env,
  event: {
    eventId: string;
    eventType: string;
    occurredAt: number;
    source: WebhookEventSource;
  }
) {
  const offered = offeredEvent(event.eventType);

  if (!offered) return null;

  const data = await offered.data(env, event.source);

  if (!data) return null;

  const resourceId =
    (offered.resource &&
      "resourceId" in event.source &&
      event.source.resourceId) ||
    null;

  await createDb(env.DB)
    .insert(eventJournal)
    .values({
      eventId: event.eventId,
      eventType: event.eventType,
      resourceId,
      data,
      occurredAt: new Date(event.occurredAt),
    })
    .onConflictDoNothing();

  await pokeEventHub(env);

  return {
    eventType: event.eventType,
    resource:
      offered.resource && resourceId
        ? { resource: offered.resource, id: resourceId }
        : null,
  };
}

/**
 * Removes events older than a week, remembering per type how far, so an
 * older cursor for that type reports a gap.
 */
export async function cleanupEventJournal(db: Database) {
  const [oldest] = await db
    .select({ seq: max(eventJournal.seq) })
    .from(eventJournal)
    .where(
      lt(eventJournal.journaledAt, new Date(Date.now() - JOURNAL_RETENTION_MS))
    );

  const through = oldest?.seq;

  if (!through) return;

  const removed = await db
    .select({ eventType: eventJournal.eventType, seq: max(eventJournal.seq) })
    .from(eventJournal)
    .where(lte(eventJournal.seq, through))
    .groupBy(eventJournal.eventType);

  await db.batch([
    db.delete(eventJournal).where(lte(eventJournal.seq, through)),
    ...removed.map((type) =>
      db
        .insert(eventJournalPruned)
        .values({ eventType: type.eventType, throughSeq: type.seq ?? 0 })
        .onConflictDoUpdate({
          target: eventJournalPruned.eventType,
          set: {
            throughSeq: sql`max(${eventJournalPruned.throughSeq}, excluded.through_seq)`,
          },
        })
    ),
  ]);
}
