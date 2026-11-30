import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

import { userTargetRefusalReason } from "../../shared/workspace";
import {
  actsAsAdministrator,
  adminAccessRefusal,
  effectivePermissions,
} from "../auth/permissions";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { users } from "../db/schema";
import type { AppEnv } from "../env";
import { inJsonList } from "../lib/batch";
import { apiError } from "../lib/http";

export type UserTargetRefusal = {
  status: 403 | 404;
  code: "FORBIDDEN" | "NOT_FOUND";
  message: string;
};

const unknownPerson: UserTargetRefusal = {
  status: 404,
  code: "NOT_FOUND",
  message: "User not found",
};

type Target = Pick<typeof users.$inferSelect, "role" | "permissions">;

/**
 * Whether the signed-in person may act on `target`
 * (`userTargetRefusalReason`, shared with the admin UI).
 */
function targetRefusal(c: Context<AppEnv>, target: Target) {
  const actor = c.get("user");

  const reason = userTargetRefusalReason(
    { role: actor.role, permissions: effectivePermissions(actor) },
    { role: target.role, permissions: effectivePermissions(target) }
  );

  if (reason === "administrator") {
    return {
      status: 403,
      code: "FORBIDDEN",
      message: "Only administrators can manage an administrator",
    } satisfies UserTargetRefusal;
  }

  if (reason === "permissions") {
    return {
      status: 403,
      code: "FORBIDDEN",
      message: "You can only manage people whose permissions you also hold",
    } satisfies UserTargetRefusal;
  }

  return null;
}

/**
 * Whether the signed-in person may act on each of `targetUserIds`
 * (`targetRefusal`), read together: the first person's refusal, in their
 * order, or null when all may be. An unknown person is never allowed.
 */
export async function userTargetRefusal(
  c: Context<AppEnv>,
  db: Database,
  targetUserIds: readonly string[]
) {
  const targets = new Map(
    (
      await db
        .select({
          id: users.id,
          role: users.role,
          permissions: users.permissions,
        })
        .from(users)
        .where(inJsonList(users.id, targetUserIds))
    ).map((target) => [target.id, target])
  );

  for (const userId of targetUserIds) {
    const target = targets.get(userId);
    const refusal = target ? targetRefusal(c, target) : unknownPerson;

    if (refusal) return refusal;
  }

  return null;
}

/**
 * Route middleware for `/users/:id/*` and the like: checks the person the
 * route names, read from Hono's decoded route parameter, so the target is
 * exactly the one the handler acts on.
 */
export const guardUserTarget = (param: string) =>
  createMiddleware<AppEnv>(async (c, next) => {
    const db = createDb(c.env.DB);
    const userId = c.req.param(param) ?? "";
    const refusal = await userTargetRefusal(c, db, [userId]);

    if (refusal) {
      return apiError(c, refusal.status, refusal.code, refusal.message);
    }

    // Renaming, disabling or signing out another administrator: an app does
    // it only with admin.access, as it would anything else of theirs.
    if (userId !== c.get("user").id && !actsAsAdministrator(c)) {
      const [target] = await db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (target?.role === "admin") {
        const accessRefusal = adminAccessRefusal(c);

        if (accessRefusal) return accessRefusal;
      }
    }

    await next();
  });
