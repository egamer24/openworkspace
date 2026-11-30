import { and, desc, eq, gt } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { Database } from "../db/client";
import { sessions } from "../db/schema";
import { endedSessionPushDeletion } from "../push/delivery";

export async function sessionsForUser(
  db: Database,
  userId: string,
  currentSessionId: string
) {
  const rows = await db
    .select({
      id: sessions.id,
      userAgent: sessions.userAgent,
      location: sessions.location,
      ipAddress: sessions.ipAddress,
      createdAt: sessions.createdAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, new Date())))
    .orderBy(desc(sessions.createdAt), desc(sessions.id));

  return rows.map((row) => ({
    ...row,
    isCurrent: row.id === currentSessionId,
  }));
}

/**
 * The way a person's sessions end: deleting those `where` picks, and in
 * the same D1 batch the push subscriptions of their devices. The first
 * statement returns the ids deleted.
 */
export function endSessions(db: Database, userId: string, where?: SQL) {
  return [
    db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), where))
      .returning({ id: sessions.id }),
    endedSessionPushDeletion(db, userId),
  ] as const;
}

/** Ends one of a person's sessions on purpose; null when they have no such session. */
export async function revokeUserSession(
  db: Database,
  userId: string,
  sessionId: string
) {
  const [[revoked]] = await db.batch(
    endSessions(db, userId, eq(sessions.id, sessionId))
  );

  return revoked ?? null;
}
