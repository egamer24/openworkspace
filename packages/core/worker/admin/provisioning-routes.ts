import { and, count, eq, inArray } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import { serverCallbackUrlSchema } from "../../shared/sso-fields";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import {
  oidcClients,
  samlApplications,
  scimConnections,
  scimResources,
} from "../db/schema";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { zValidator } from "../lib/validator";
import {
  requestScimSync,
  resetScimSyncState,
  sameScimServer,
  saveScimConnection,
  scimApplicationEnabled,
  testScimConnection,
} from "../scim/sync";

const provisioningInputSchema = z.object({
  enabled: z.boolean(),
  baseUrl: serverCallbackUrlSchema,
  /** Omit to keep the saved token; required when the URL moves to another origin. */
  token: z.string().trim().min(1).max(4096).optional(),
});

const provisioningTestSchema = z.object({
  baseUrl: serverCallbackUrlSchema,
  token: z.string().trim().min(1).max(4096).optional(),
});

type AppKind = "oidc-clients" | "saml-applications";

function connectionColumn(kind: AppKind) {
  return kind === "oidc-clients"
    ? scimConnections.oidcClientId
    : scimConnections.samlApplicationId;
}

async function applicationExists(db: Database, kind: AppKind, id: string) {
  const rows =
    kind === "oidc-clients"
      ? await db
          .select({ id: oidcClients.id })
          .from(oidcClients)
          // Self-registered MCP clients have no provisioning.
          .where(
            and(eq(oidcClients.id, id), eq(oidcClients.registration, "admin"))
          )
      : await db
          .select({ id: samlApplications.id })
          .from(samlApplications)
          .where(eq(samlApplications.id, id));

  return rows.length > 0;
}

async function savedConnection(db: Database, kind: AppKind, id: string) {
  const [connection] = await db
    .select()
    .from(scimConnections)
    .where(eq(connectionColumn(kind), id))
    .limit(1);

  return connection;
}

/** Each application's provisioning status for the admin overview, by `oidc:` or `saml:` id. */
export async function provisioningSummaries(
  db: Database,
  app?: { kind: AppKind; id: string }
) {
  const owner = app ? eq(connectionColumn(app.kind), app.id) : undefined;

  const [connections, counts] = await Promise.all([
    db
      .select({
        id: scimConnections.id,
        oidcClientId: scimConnections.oidcClientId,
        samlApplicationId: scimConnections.samlApplicationId,
        enabled: scimConnections.enabled,
        applicationEnabled: scimApplicationEnabled(db),
        baseUrl: scimConnections.baseUrl,
        lastSyncAt: scimConnections.lastSyncAt,
        lastSuccessAt: scimConnections.lastSuccessAt,
        lastError: scimConnections.lastError,
        syncRequestedAt: scimConnections.syncRequestedAt,
        leaseUntil: scimConnections.leaseUntil,
      })
      .from(scimConnections)
      .where(owner),
    db
      .select({
        connectionId: scimResources.connectionId,
        kind: scimResources.kind,
        active: scimResources.active,
        total: count(),
      })
      .from(scimResources)
      .where(
        owner &&
          inArray(
            scimResources.connectionId,
            db
              .select({ id: scimConnections.id })
              .from(scimConnections)
              .where(owner)
          )
      )
      .groupBy(
        scimResources.connectionId,
        scimResources.kind,
        scimResources.active
      ),
  ]);

  const summaries = new Map<string, ReturnType<typeof summary>>();

  function summary(connection: (typeof connections)[number]) {
    const own = counts.filter((row) => row.connectionId === connection.id);

    return {
      enabled: connection.enabled,
      paused: connection.enabled && !connection.applicationEnabled,
      baseUrl: connection.baseUrl,
      lastSyncAt: connection.lastSyncAt,
      lastSuccessAt: connection.lastSuccessAt,
      lastError: connection.lastError,
      syncing:
        connection.enabled &&
        connection.applicationEnabled &&
        Boolean(
          (connection.leaseUntil && connection.leaseUntil > new Date()) ||
          (connection.syncRequestedAt &&
            (!connection.lastError ||
              !connection.lastSyncAt ||
              connection.syncRequestedAt > connection.lastSyncAt))
        ),
      users: own.find((row) => row.kind === "user" && row.active)?.total ?? 0,
      deactivatedUsers:
        own.find((row) => row.kind === "user" && !row.active)?.total ?? 0,
      groups: own.find((row) => row.kind === "group")?.total ?? 0,
    };
  }

  for (const connection of connections) {
    const key = connection.oidcClientId
      ? `oidc:${connection.oidcClientId}`
      : `saml:${connection.samlApplicationId}`;

    summaries.set(key, summary(connection));
  }

  return summaries;
}

async function provisioningStatus(
  c: Context<AppEnv>,
  kind: AppKind,
  id: string
) {
  const summaries = await provisioningSummaries(createDb(c.env.DB), {
    kind,
    id,
  });

  const key = kind === "oidc-clients" ? `oidc:${id}` : `saml:${id}`;
  const provisioning = summaries.get(key);

  return c.json({ ok: true as const, provisioning: provisioning ?? null });
}

async function saveProvisioning(
  c: Context<AppEnv>,
  kind: AppKind,
  id: string,
  input: z.infer<typeof provisioningInputSchema>
) {
  const db = createDb(c.env.DB);

  if (!(await applicationExists(db, kind, id))) {
    return apiError(c, 404, "NOT_FOUND", "Application not found");
  }

  const saved = await saveScimConnection(
    db,
    kind === "oidc-clients" ? { oidcClientId: id } : { samlApplicationId: id },
    { ...input, verifyTokenChange: true }
  );

  if ("refused" in saved) {
    return apiError(c, 400, "BAD_REQUEST", saved.refused);
  }

  if (saved.connection.enabled) {
    await requestScimSync(c.env, [saved.connection.id]);
  }

  return c.json({ ok: true as const });
}

async function removeProvisioning(
  c: Context<AppEnv>,
  kind: AppKind,
  id: string
) {
  // People already provisioned stay in the application.
  await createDb(c.env.DB)
    .delete(scimConnections)
    .where(eq(connectionColumn(kind), id));

  return c.json({ ok: true as const });
}

async function syncNow(c: Context<AppEnv>, kind: AppKind, id: string) {
  const db = createDb(c.env.DB);

  const [connection] = await db
    .select({
      id: scimConnections.id,
      enabled: scimConnections.enabled,
      applicationEnabled: scimApplicationEnabled(db),
    })
    .from(scimConnections)
    .where(eq(connectionColumn(kind), id));

  if (!connection) {
    return apiError(c, 404, "NOT_FOUND", "Provisioning is not set up");
  }

  if (!connection.enabled) {
    return apiError(c, 400, "BAD_REQUEST", "Turn provisioning on first");
  }

  if (!connection.applicationEnabled) {
    return apiError(c, 400, "BAD_REQUEST", "Turn on sign-in before syncing");
  }

  await resetScimSyncState(db, connection.id);
  await requestScimSync(c.env, [connection.id]);

  return c.json({ ok: true as const });
}

async function testProvisioning(
  c: Context<AppEnv>,
  kind: AppKind,
  id: string,
  input: z.infer<typeof provisioningTestSchema>
) {
  const saved = input.token
    ? undefined
    : await savedConnection(createDb(c.env.DB), kind, id);

  const token =
    input.token ??
    (saved && sameScimServer(saved.baseUrl, input.baseUrl)
      ? saved.token
      : undefined);

  if (!token) {
    return apiError(
      c,
      400,
      "BAD_REQUEST",
      saved
        ? "The SCIM URL moved to another server; enter the token for it"
        : "Enter the application's SCIM token"
    );
  }

  return c.json({
    ok: true as const,
    ...(await testScimConnection(input.baseUrl, token)),
  });
}

export const provisioningAdminRoutes = new Hono<AppEnv>()
  .get("/oidc-clients/:id/provisioning", (c) =>
    provisioningStatus(c, "oidc-clients", c.req.param("id"))
  )
  .get("/saml-applications/:id/provisioning", (c) =>
    provisioningStatus(c, "saml-applications", c.req.param("id"))
  )
  .put(
    "/oidc-clients/:id/provisioning",
    zValidator("json", provisioningInputSchema),
    (c) =>
      saveProvisioning(
        c,
        "oidc-clients",
        c.req.param("id"),
        c.req.valid("json")
      )
  )
  .put(
    "/saml-applications/:id/provisioning",
    zValidator("json", provisioningInputSchema),
    (c) =>
      saveProvisioning(
        c,
        "saml-applications",
        c.req.param("id"),
        c.req.valid("json")
      )
  )
  .delete("/oidc-clients/:id/provisioning", (c) =>
    removeProvisioning(c, "oidc-clients", c.req.param("id"))
  )
  .delete("/saml-applications/:id/provisioning", (c) =>
    removeProvisioning(c, "saml-applications", c.req.param("id"))
  )
  .post("/oidc-clients/:id/provisioning/sync", (c) =>
    syncNow(c, "oidc-clients", c.req.param("id"))
  )
  .post("/saml-applications/:id/provisioning/sync", (c) =>
    syncNow(c, "saml-applications", c.req.param("id"))
  )
  .post(
    "/oidc-clients/:id/provisioning/test",
    zValidator("json", provisioningTestSchema),
    (c) =>
      testProvisioning(
        c,
        "oidc-clients",
        c.req.param("id"),
        c.req.valid("json")
      )
  )
  .post(
    "/saml-applications/:id/provisioning/test",
    zValidator("json", provisioningTestSchema),
    (c) =>
      testProvisioning(
        c,
        "saml-applications",
        c.req.param("id"),
        c.req.valid("json")
      )
  );
