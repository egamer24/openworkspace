import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";

import { demoUpdates } from "../../dev/seed/updates";
import { createDb } from "../db/client";
import { users } from "../db/schema";
import { applyDeclarations } from "../declarations";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { zValidator } from "../lib/validator";
import { runModuleHooks } from "../modules";
import { browserLoginTransaction } from "../oidc/transaction";
import { browserSamlTransaction } from "../saml/transaction";
import { mockBootstrapSchema, mockLoginSchema } from "./schemas";
import { createFirstAdministrator } from "./service";
import { establishSession } from "./session";
import { completeSignIn, signInError } from "./sign-in";

/**
 * Mock sign-in and the seeded demo exist for local development only: the
 * ALLOW_MOCK_AUTH flag must be set and the request must be for localhost or
 * 127.0.0.1, so a deployment with the flag left on still refuses it.
 */
export function mockAuthAllowed(c: {
  env: AppEnv["Bindings"];
  req: { url: string };
}) {
  return (
    c.env.ALLOW_MOCK_AUTH === "true" &&
    ["localhost", "127.0.0.1"].includes(new URL(c.req.url).hostname)
  );
}

/**
 * The demo's update notice (Administration's /updates): its administrator
 * sees a fixed snapshot, so the notice shows however far the packages are.
 */
export const mockDemoUpdates = createMiddleware<AppEnv>(async (c, next) => {
  if (mockAuthAllowed(c) && c.get("user").id === "usr_demo_admin") {
    return c.json({ ok: true as const, checkFailed: false, ...demoUpdates });
  }

  await next();
});

export const mockAuthRoutes = new Hono<AppEnv>()
  .post("/bootstrap", zValidator("json", mockBootstrapSchema), async (c) => {
    if (!mockAuthAllowed(c)) {
      return apiError(c, 404, "NOT_FOUND", "Not found");
    }

    const db = createDb(c.env.DB);

    const userId = await createFirstAdministrator(db, c.req.valid("json"));
    await establishSession(db, c, userId);
    // What alchemy.run.ts declares needed an administrator to own it.
    await applyDeclarations(c.env);

    return c.json({ ok: true as const });
  })
  .post("/login", zValidator("json", mockLoginSchema), async (c) => {
    if (!mockAuthAllowed(c)) {
      return apiError(c, 404, "NOT_FOUND", "Not found");
    }

    const db = createDb(c.env.DB);
    const input = c.req.valid("json");

    if (input.oidcRequestId) {
      await browserLoginTransaction(db, c, input.oidcRequestId);
    }

    if (input.samlRequestId) {
      await browserSamlTransaction(db, c, input.samlRequestId);
    }

    const [user] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, input.userId), eq(users.status, "active")))
      .limit(1);

    if (!user) return apiError(c, 404, "NOT_FOUND", "User not found");

    if (user.id === "usr_demo_admin") {
      await runModuleHooks("seedDemo", c.env, { db, userId: user.id });
    }

    return c.json({
      ok: true as const,
      ...(await completeSignIn(db, c, user.id, input)),
    });
  })
  .onError(signInError);
