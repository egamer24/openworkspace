import { and, eq, isNull, isNotNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { users } from "../db/schema";
import { normalizeAddress } from "../lib/ids";

/** A person as a backup names them: their id there, and the address they signed in with. */
export type BackedUpPerson = { id: string; address: string | null };

/**
 * Who a backed-up person is in this workspace, for core's restore and every
 * module's: the person with their id, if they are still here; else whoever
 * signs in with their address (the administrator who set the workspace up
 * again to restore it). Read once, before a restore adds anyone; null when
 * the person isn't here.
 */
export async function backedUpPeople(db: Database) {
  const rows = await db
    .select({ id: users.id, email: users.email })
    .from(users);

  const ids = new Set(rows.map((row) => row.id));
  const owners = new Map(rows.map((row) => [row.email, row.id]));

  return (person: BackedUpPerson) => {
    if (ids.has(person.id)) return person.id;

    return person.address
      ? (owners.get(normalizeAddress(person.address)) ?? null)
      : null;
  };
}

/** Resolve only the people named by this piece, matching id before address. */
export async function resolveBackedUpPeople(
  db: Database,
  people: BackedUpPerson[]
) {
  const matches = new Map<BackedUpPerson, string>();

  if (!people.length) return matches;

  const keys = people.map(({ id, address }) => ({
    id,
    email: address === null ? null : normalizeAddress(address),
  }));

  const byId = alias(users, "by_id");
  const byEmail = alias(users, "by_email");
  // A single JSON parameter keeps large lists within D1's bind limit.
  const id = sql<string>`coalesce(${byId.id}, ${byEmail.id})`;

  const rows = await db
    .select({ position: sql<number>`person.key`, id })
    .from(sql`json_each(${JSON.stringify(keys)}) as person`)
    .leftJoin(byId, eq(byId.id, sql`person.value ->> 'id'`))
    .leftJoin(
      byEmail,
      and(isNull(byId.id), eq(byEmail.email, sql`person.value ->> 'email'`))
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
