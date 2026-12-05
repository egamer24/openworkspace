import { Hono } from "hono";

import { applyDeclarations } from "./declarations";
import type { AppEnv } from "./env";
import { hashToken } from "./lib/crypto";
import { apiError } from "./lib/http";

/**
 * What the deploy asks of the Worker once it is live (alchemy/declarations.ts),
 * with the key only the deploy and the Worker hold (DEPLOY_KEY).
 */
export const deployRoutes = new Hono<AppEnv>().post(
  "/declarations",
  async (c) => {
    const given = c.req.header("authorization")?.replace(/^Bearer /u, "");
    const key = c.env.DEPLOY_KEY;

    // Compared as hashes, so the time taken says nothing about the key.
    if (!key || !given || (await hashToken(given)) !== (await hashToken(key))) {
      return apiError(c, 401, "UNAUTHORIZED", "Not the deploy");
    }

    return c.json({ ok: true as const, ...(await applyDeclarations(c.env)) });
  }
);
