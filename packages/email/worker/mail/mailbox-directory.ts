import { createDb, inJsonList } from "@open-workspace/core/module";
import { sessions, users } from "@open-workspace/core/schema";
import { and, eq, gt } from "drizzle-orm";

import { mailboxAccess } from "../db/schema";

export type ActiveMailboxSession = {
  id: string;
  tokenHash: string;
  userId: string;
};

export function listActiveMailboxSessions(
  binding: D1Database,
  mailboxId: string,
  sessionIds: string[],
  now: number
) {
  if (!sessionIds.length) return Promise.resolve([]);

  return createDb(binding)
    .select({
      id: sessions.id,
      tokenHash: sessions.tokenHash,
      userId: sessions.userId,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(mailboxAccess, eq(mailboxAccess.userId, sessions.userId))
    .where(
      and(
        inJsonList(sessions.id, sessionIds),
        eq(mailboxAccess.mailboxId, mailboxId),
        gt(sessions.expiresAt, new Date(now)),
        eq(users.status, "active")
      )
    )
    .all();
}

export function listMailboxUsersByIds(
  binding: D1Database,
  mailboxId: string,
  userIds: string[]
) {
  if (!userIds.length) return Promise.resolve([]);

  return createDb(binding)
    .select({ id: users.id, name: users.name })
    .from(mailboxAccess)
    .innerJoin(users, eq(users.id, mailboxAccess.userId))
    .where(
      and(
        eq(mailboxAccess.mailboxId, mailboxId),
        inJsonList(mailboxAccess.userId, userIds)
      )
    )
    .all();
}
