import { and, desc, eq, ne } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import { WORKSPACE_SCOPE } from "../../shared/oidc";
import { oauthScope } from "../auth/oauth-scopes";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { oidcClients, oidcGrants, users } from "../db/schema";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { zValidator } from "../lib/validator";
import {
  disconnectFromClient,
  setClientEnabled,
} from "../oidc/backchannel-logout";
import {
  clientHost,
  lastAppUse,
  selfRegistrationAllowed,
  setSelfRegistrationAllowed,
} from "../oidc/mcp-clients";
import { scopeInfo } from "../oidc/scopes";

async function selfRegisteredClient(db: Database, clientId: string) {
  const [client] = await db
    .select({
      id: oidcClients.id,
      enabled: oidcClients.enabled,
      allowedScopes: oidcClients.allowedScopes,
      backchannelLogoutUri: oidcClients.backchannelLogoutUri,
    })
    .from(oidcClients)
    .where(
      and(eq(oidcClients.id, clientId), ne(oidcClients.registration, "admin"))
    )
    .limit(1);

  return client ?? null;
}

/**
 * Apps that registered themselves (MCP clients, by RFC 7591 or a metadata
 * document), across the workspace: who connected them, and the means to
 * turn one off for everyone or cut one person's connection. Administrators
 * only (the section is not delegated); an app's token needs admin.workspace.
 */
export const mcpClientAdminRoutes = new Hono<AppEnv>()
  .use("/mcp-clients/*", oauthScope(WORKSPACE_SCOPE))
  .get("/mcp-clients", async (c) => {
    const db = createDb(c.env.DB);

    const [clients, grants, lastUse, allowSelfRegistration] = await Promise.all(
      [
        db
          .select({
            id: oidcClients.id,
            name: oidcClients.name,
            registration: oidcClients.registration,
            redirectUris: oidcClients.redirectUris,
            enabled: oidcClients.enabled,
            lastUsedAt: oidcClients.lastUsedAt,
            createdAt: oidcClients.createdAt,
          })
          .from(oidcClients)
          .where(ne(oidcClients.registration, "admin"))
          .orderBy(desc(oidcClients.createdAt)),
        db
          .select({
            clientId: oidcGrants.clientId,
            userId: oidcGrants.userId,
            name: users.name,
            scopes: oidcGrants.scopes,
            grantedAt: oidcGrants.grantedAt,
          })
          .from(oidcGrants)
          .innerJoin(users, eq(users.id, oidcGrants.userId))
          .innerJoin(oidcClients, eq(oidcClients.id, oidcGrants.clientId))
          .where(ne(oidcClients.registration, "admin"))
          .orderBy(desc(oidcGrants.grantedAt)),
        lastAppUse(db),
        selfRegistrationAllowed(db),
      ]
    );

    return c.json({
      ok: true as const,
      allowSelfRegistration,
      clients: clients.map(({ redirectUris, ...client }) => ({
        ...client,
        host: clientHost({ ...client, redirectUris }),
        connections: grants
          .filter((grant) => grant.clientId === client.id)
          .map((grant) => ({
            userId: grant.userId,
            name: grant.name,
            grantedAt: grant.grantedAt,
            lastUsedAt: lastUse(client.id, grant.userId),
            scopes: scopeInfo(grant.scopes),
          })),
      })),
    });
  })
  .put(
    "/mcp-clients/registration",
    zValidator("json", z.object({ allowed: z.boolean() })),
    async (c) => {
      await setSelfRegistrationAllowed(
        createDb(c.env.DB),
        c.req.valid("json").allowed
      );

      return c.json({ ok: true as const });
    }
  )
  /** Turns an app off for everyone: its tokens and consents go, and it may not sign anyone in. */
  .patch(
    "/mcp-clients/:id",
    zValidator("json", z.object({ enabled: z.boolean() })),
    async (c) => {
      const db = createDb(c.env.DB);
      const clientId = c.req.param("id");
      const client = await selfRegisteredClient(db, clientId);

      if (!client) return apiError(c, 404, "NOT_FOUND", "App not found");
      await setClientEnabled(
        c.env,
        db,
        client,
        c.req.valid("json").enabled,
        c.get("user").id
      );

      return c.json({ ok: true as const });
    }
  )
  /** Cuts one person's connection; they can connect the app again. */
  .delete("/mcp-clients/:id/connections/:userId", async (c) => {
    const db = createDb(c.env.DB);
    const clientId = c.req.param("id");
    const userId = c.req.param("userId");

    if (!(await selfRegisteredClient(db, clientId))) {
      return apiError(c, 404, "NOT_FOUND", "App not found");
    }

    await disconnectFromClient(c.env, db, {
      clientId,
      userId,
      actorUserId: c.get("user").id,
    });

    return c.json({ ok: true as const });
  });
