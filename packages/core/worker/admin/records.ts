import { and, eq, exists, ne, or, sql } from "drizzle-orm";

import type { Database } from "../db/client";
import { teams, users } from "../db/schema";
import { inJsonList } from "../lib/batch";

export async function hasKnownUserIds(db: Database, ids: string[]) {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(inJsonList(users.id, ids));

  return rows.length === ids.length;
}

export async function hasKnownTeamIds(db: Database, ids: string[]) {
  const rows = await db
    .select({ id: teams.id })
    .from(teams)
    .where(inJsonList(teams.id, ids));

  return rows.length === ids.length;
}

/**
 * For an UPDATE of `userId` that demotes or disables them: true unless they
 * are the last active administrator. Part of the statement itself, so two
 * such changes racing each other cannot both pass it.
 */
export function anotherActiveAdministratorRemains(
  db: Database,
  userId: string
) {
  return or(
    ne(users.role, "admin"),
    ne(users.status, "active"),
    exists(
      db
        .select({ one: sql`1` })
        .from(users)
        .where(
          and(
            eq(users.role, "admin"),
            eq(users.status, "active"),
            ne(users.id, userId)
          )
        )
    )
  );
}
