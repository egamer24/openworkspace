import { and, eq, isNull, isNotNull, sql } from "drizzle-orm";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxes, users } from "../db/schema";
import { mailboxAddressParts, normalizeMailboxAddress } from "../lib/ids";

/** A person as a backup names them: their id there, and their primary address. */
export type BackedUpPerson = { id: string; address: string | null };

/**
 * Who a backed-up person is in this workspace, for core's restore and every
 * module's: the person with their id, if they are still here; else whoever
 * has their primary address as their own primary (the administrator who set
 * the workspace up again to restore it). An address that is only someone's
 * alias now says nothing of who they are. Read once, before a restore adds
 * anyone; null when the person isn't here.
 */
export async function backedUpPeople(db: Database) {
  const [userRows, primaries] = await Promise.all([
    db.select({ id: users.id }).from(users),
    db
      .select({
        ownerUserId: mailboxes.ownerUserId,
        address: mailboxAddressSql,
      })
      .from(mailboxes)
      .where(eq(mailboxes.isPrimary, true)),
  ]);

  const ids = new Set(userRows.map((row) => row.id));

  const owners = new Map(
    primaries.flatMap((row) =>
      row.ownerUserId ? [[row.address, row.ownerUserId]] : []
    )
  );

  return (person: BackedUpPerson) => {
    if (ids.has(person.id)) return person.id;

    return person.address
      ? (owners.get(normalizeMailboxAddress(person.address)) ?? null)
      : null;
  };
}

/** Resolve only the people named by this piece, matching id before primary address. */
export async function resolveBackedUpPeople(
  db: Database,
  people: BackedUpPerson[]
) {
  const matches = new Map<BackedUpPerson, string>();

  if (!people.length) return matches;

  const keys = people.map(({ id, address }) => ({
    id,
    ...mailboxAddressParts(address ?? ""),
  }));

  // A single JSON parameter keeps large lists within D1's bind limit.
  const id = sql<string>`coalesce(${users.id}, ${mailboxes.ownerUserId})`;

  const rows = await db
    .select({ position: sql<number>`person.key`, id })
    .from(sql`json_each(${JSON.stringify(keys)}) as person`)
    .leftJoin(users, eq(users.id, sql`person.value ->> 'id'`))
    .leftJoin(
      mailboxes,
      and(
        isNull(users.id),
        eq(mailboxes.isPrimary, true),
        eq(mailboxes.domain, sql`person.value ->> 'domain'`),
        eq(mailboxes.localPart, sql`person.value ->> 'localPart'`)
      )
    )
    .where(isNotNull(id));

  for (const row of rows) matches.set(people[row.position], row.id);

  return matches;
}

export async function restoredReaderIds(
  db: D1Database,
  readers: BackedUpPerson[]
) {
  const matches = await resolveBackedUpPeople(createDb(db), readers);

  return [...new Set(matches.values())];
}
