/** OIDC apps an administrator registers: creating, changing, deleting them and rotating their secret. */
import { waitUntil } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";

import { isPrivilegedScope } from "../../shared/oidc";
import { actsAsAdministrator } from "../auth/permissions";
import { createDb } from "../db/client";
import { oidcClients } from "../db/schema";
import type { AppEnv } from "../env";
import { randomToken, hashToken } from "../lib/crypto";
import { apiError } from "../lib/http";
import { createId } from "../lib/ids";
import { zValidator } from "../lib/validator";
import {
  clientChangeSessions,
  changedClientStatements,
  endOidcSessions,
  sendBackchannelLogouts,
} from "../oidc/backchannel-logout";
import { insertOidcAudit } from "../oidc/service";
import { accessTeamStatements } from "../sso/access-team-statements";
import { changesAccess } from "./access-changes";
import { hasKnownTeamIds } from "./records";
import { createOidcClientSchema, updateOidcClientSchema } from "./schemas";

async function registrationRefusal(
  c: Context<AppEnv>,
  input: z.output<typeof createOidcClientSchema>
) {
  const refused = privilegedClientRefusal(c, input);

  if (refused) return refused;
  const teams = input.accessTeams.map((team) => team.teamId);

  if (!(await hasKnownTeamIds(createDb(c.env.DB), teams))) {
    return apiError(c, 400, "BAD_REQUEST", "Unknown team");
  }

  return null;
}

export const oidcClientAdminRoutes = new Hono<AppEnv>()
  .post(
    "/oidc-clients/validate",
    zValidator("json", createOidcClientSchema),
    async (c) =>
      (await registrationRefusal(c, c.req.valid("json"))) ??
      c.json({ ok: true as const })
  )
  .post(
    "/oidc-clients",
    changesAccess,
    zValidator("json", createOidcClientSchema),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const refused = await registrationRefusal(c, input);

      if (refused) return refused;

      const id = createId("cli");

      const clientSecret =
        input.clientType === "confidential"
          ? `owsec_${randomToken()}`
          : undefined;

      const now = new Date();

      // Nothing on a new client can be taken: its id is new, its access
      // teams known and distinct. Any failure is the server's.
      await db.batch([
        db.insert(oidcClients).values({
          id,
          name: input.name,
          clientType: input.clientType,
          secretHash: clientSecret ? await hashToken(clientSecret) : null,
          redirectUris: input.redirectUris,
          postLogoutRedirectUris: input.postLogoutRedirectUris,
          backchannelLogoutUri: input.backchannelLogoutUri,
          allowedOrigins: input.allowedOrigins,
          allowedScopes: input.allowedScopes,
          trusted: input.trusted,
          enabled: input.enabled,
          requirePkce: input.clientType === "public" || input.requirePkce,
          createdByUserId: c.get("user").id,
          createdAt: now,
          updatedAt: now,
        }),
        ...accessTeamStatements(
          db,
          { protocol: "oidc", id },
          input.accessTeams
        ),
        insertOidcAudit(db, {
          eventType: "client.created",
          actorUserId: c.get("user").id,
          clientId: id,
        }),
      ]);

      return c.json(
        {
          ok: true as const,
          clientId: id,
          clientSecret: clientSecret ?? null,
        },
        201
      );
    }
  )
  .patch(
    "/oidc-clients/:id",
    changesAccess,
    zValidator("json", updateOidcClientSchema),
    async (c) => {
      const input = c.req.valid("json");
      const clientId = c.req.param("id");
      const db = createDb(c.env.DB);

      const [client] = await db
        .select({
          id: oidcClients.id,
          clientType: oidcClients.clientType,
          allowedScopes: oidcClients.allowedScopes,
          enabled: oidcClients.enabled,
          trusted: oidcClients.trusted,
          redirectUris: oidcClients.redirectUris,
          postLogoutRedirectUris: oidcClients.postLogoutRedirectUris,
          allowedOrigins: oidcClients.allowedOrigins,
          backchannelLogoutUri: oidcClients.backchannelLogoutUri,
        })
        .from(oidcClients)
        .where(
          and(
            eq(oidcClients.id, clientId),
            eq(oidcClients.registration, "admin")
          )
        )
        .limit(1);

      if (!client) {
        return apiError(c, 404, "NOT_FOUND", "OIDC client not found");
      }

      const next = { ...client, ...input };

      const refused =
        privilegedClientLocked(c, client, next) ??
        privilegedClientRefusal(c, next, client);

      if (refused) return refused;

      if (client.clientType !== next.clientType) {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "Client type cannot be changed after creation"
        );
      }

      if (
        !(await hasKnownTeamIds(
          db,
          (input.accessTeams ?? []).map((team) => team.teamId)
        ))
      ) {
        return apiError(c, 400, "BAD_REQUEST", "Unknown team");
      }

      const now = new Date();

      const sessions = await clientChangeSessions(db, client, next);

      await db.batch([
        db
          .update(oidcClients)
          .set({
            name: input.name,
            clientType: input.clientType,
            redirectUris: input.redirectUris,
            postLogoutRedirectUris: input.postLogoutRedirectUris,
            backchannelLogoutUri: input.backchannelLogoutUri,
            allowedOrigins: input.allowedOrigins,
            allowedScopes: input.allowedScopes,
            trusted: input.trusted,
            enabled: input.enabled,
            requirePkce: client.clientType === "public" || input.requirePkce,
            updatedAt: now,
          })
          .where(eq(oidcClients.id, clientId)),
        ...changedClientStatements(db, clientId, input.accessTeams),
        ...sessions.statements,
        insertOidcAudit(db, {
          eventType: "client.updated",
          actorUserId: c.get("user").id,
          clientId,
        }),
      ]);

      waitUntil(sendBackchannelLogouts(c.env, await sessions.after()));

      return c.json({ ok: true as const });
    }
  )
  .delete("/oidc-clients/:id", changesAccess, async (c) => {
    const db = createDb(c.env.DB);
    const clientId = c.req.param("id");

    // Apps that registered themselves (MCP) are managed elsewhere.
    const [client] = await db
      .select({ id: oidcClients.id })
      .from(oidcClients)
      .where(
        and(eq(oidcClients.id, clientId), eq(oidcClients.registration, "admin"))
      )
      .limit(1);

    if (!client) return apiError(c, 404, "NOT_FOUND", "OIDC client not found");

    // Its sessions end with it: read who to tell, and where, before they go.
    const { statements, logouts: loggedOut } = await endOidcSessions(db, {
      clientId,
    });

    await db.batch([
      ...statements,
      db.delete(oidcClients).where(eq(oidcClients.id, clientId)),
      insertOidcAudit(db, {
        eventType: "client.deleted",
        actorUserId: c.get("user").id,
        clientId,
      }),
    ]);

    waitUntil(sendBackchannelLogouts(c.env, loggedOut));

    return c.json({ ok: true as const });
  })
  .post("/oidc-clients/:id/rotate-secret", async (c) => {
    const db = createDb(c.env.DB);
    const clientId = c.req.param("id");

    const [client] = await db
      .select({
        type: oidcClients.clientType,
        trusted: oidcClients.trusted,
        allowedScopes: oidcClients.allowedScopes,
      })
      .from(oidcClients)
      .where(
        and(eq(oidcClients.id, clientId), eq(oidcClients.registration, "admin"))
      )
      .limit(1);

    if (!client) return apiError(c, 404, "NOT_FOUND", "OIDC client not found");
    const locked = privilegedClientLocked(c, client, null);

    if (locked) return locked;

    if (client.type !== "confidential") {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "Public clients do not use secrets"
      );
    }

    const clientSecret = `owsec_${randomToken()}`;
    await db.batch([
      db
        .update(oidcClients)
        .set({
          secretHash: await hashToken(clientSecret),
          updatedAt: new Date(),
        })
        .where(eq(oidcClients.id, clientId)),
      insertOidcAudit(db, {
        eventType: "client.secret_rotated",
        actorUserId: c.get("user").id,
        clientId,
      }),
    ]);

    return c.json({ ok: true as const, clientSecret });
  });

/**
 * Where an app that holds mail or administration scopes, or skips consent,
 * sends what people approve (its redirect, origin and back-channel
 * addresses) and its secret are administrators' to change: whoever could
 * point it elsewhere and take its secret would get what an administrator
 * later approves for it. `change` is null for a new secret.
 */
function privilegedClientLocked(
  c: Context<AppEnv>,
  client: {
    trusted: boolean;
    allowedScopes: readonly string[];
    redirectUris?: readonly string[];
    postLogoutRedirectUris?: readonly string[];
    allowedOrigins?: readonly string[];
    backchannelLogoutUri?: string | null;
  },
  change: {
    redirectUris: readonly string[];
    postLogoutRedirectUris: readonly string[];
    allowedOrigins: readonly string[];
    backchannelLogoutUri: string | null;
  } | null
) {
  if (
    actsAsAdministrator(c) ||
    !(client.trusted || client.allowedScopes.some(isPrivilegedScope))
  ) {
    return null;
  }

  const same = (a: readonly string[] | undefined, b: readonly string[]) =>
    JSON.stringify([...(a ?? [])].toSorted()) ===
    JSON.stringify([...b].toSorted());

  if (
    change &&
    same(client.redirectUris, change.redirectUris) &&
    same(client.postLogoutRedirectUris, change.postLogoutRedirectUris) &&
    same(client.allowedOrigins, change.allowedOrigins) &&
    (client.backchannelLogoutUri ?? null) === change.backchannelLogoutUri
  ) {
    return null;
  }

  return apiError(
    c,
    403,
    "FORBIDDEN",
    "Only administrators can change where an app with workspace or administration access sends people, or its secret"
  );
}

/**
 * Skipping consent, and scopes that reach mail or administration, are for
 * administrators to give an app: an app manager could otherwise hand an app
 * of theirs everyone's mail. What the app already has may stay as it is.
 */
function privilegedClientRefusal(
  c: Context<AppEnv>,
  input: { trusted: boolean; allowedScopes: readonly string[] },
  current?: { trusted: boolean; allowedScopes: readonly string[] }
) {
  if (actsAsAdministrator(c)) return null;

  if (input.trusted && !current?.trusted) {
    return apiError(
      c,
      403,
      "FORBIDDEN",
      "Only administrators can let an app skip the consent screen"
    );
  }

  const added = input.allowedScopes.filter(
    (scope) =>
      isPrivilegedScope(scope) && !current?.allowedScopes.includes(scope)
  );

  if (added.length) {
    return apiError(
      c,
      403,
      "FORBIDDEN",
      "Only administrators can let an app ask for workspace or administration access"
    );
  }

  return null;
}
