import { X509Certificate } from "node:crypto";

import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";

import { PEOPLE_READ_SCOPE, WORKSPACE_SCOPE } from "../../shared/oidc";
import { requireAuth } from "../auth/middleware";
import { mockDemoUpdates } from "../auth/mock";
import { oauthScope, oauthScopeAnyOf } from "../auth/oauth-scopes";
import { requestPermissions } from "../auth/permissions";
import { backupAdminRoutes } from "../backups/routes";
import {
  configuredMailDomains,
  unlistedMailboxDomains,
} from "../config/mail-domains";
import { createDb } from "../db/client";
import {
  mailboxAddressSql,
  mailboxKind,
  mailboxKindOrderSql,
} from "../db/mailboxes";
import {
  mailboxes,
  oidcClientAccessTeams,
  oidcClients,
  samlApplicationAccessTeams,
  samlApplications,
  teamMembers,
  teams,
  users,
} from "../db/schema";
import type { AppEnv } from "../env";
import { workspacePermissions } from "../modules";
import { OIDC_ISSUER_PATHS } from "../oidc/constants";
import { oidcError } from "../oidc/errors";
import { oidcIssuer, publicJwks } from "../oidc/keys";
import { scopeInfo, workspaceScopeIds } from "../oidc/scopes";
import { samlConfiguration, samlPublicUrls } from "../saml/configuration";
import { samlError } from "../saml/errors";
import { brandingAdminRoutes } from "../workspace-branding";
import { adminAccessGuard } from "./access-guard";
import { mailboxAdminRoutes } from "./mailbox-routes";
import { rejectDeploymentManaged } from "./managed-apps";
import { mcpClientAdminRoutes } from "./mcp-client-routes";
import { oidcClientAdminRoutes } from "./oidc-client-routes";
import { peopleAdminRoutes } from "./people-routes";
import {
  provisioningAdminRoutes,
  provisioningSummaries,
} from "./provisioning-routes";
import { samlApplicationAdminRoutes } from "./saml-routes";
import { userSessionAdminRoutes } from "./session-routes";
import { guardUserTarget } from "./target-guard";
import { teamAdminRoutes } from "./team-routes";
import { updateAdminRoutes } from "./update-routes";
import { webhookAdminRoutes } from "./webhook-routes";

type AdminSamlProvider = {
  configured: boolean;
  entityId: string | null;
  metadataUrl: string | null;
  ssoUrl: string | null;
  /** The signing certificate (public), PEM, for apps that want it pasted. */
  certificatePem: string | null;
  /** SHA-256 of the signing certificate, as colon-separated hex pairs. */
  certificateFingerprint: string | null;
  certificateExpiresAt: string | null;
  configurationError: string | null;
};

type AdminOidcProvider = {
  configured: boolean;
  issuer: string | null;
  discoveryUrl: string | null;
  authorizationUrl: string | null;
  tokenUrl: string | null;
  userinfoUrl: string | null;
  jwksUrl: string | null;
  endSessionUrl: string | null;
  configurationError: string | null;
};

/** What an app needs to talk to the OIDC provider, for the admin copy panel. */
async function adminOidcProvider(env: AppEnv["Bindings"]) {
  let issuer: string;

  try {
    issuer = oidcIssuer(env);
  } catch (error) {
    return {
      configured: false,
      issuer: null,
      discoveryUrl: null,
      authorizationUrl: null,
      tokenUrl: null,
      userinfoUrl: null,
      jwksUrl: null,
      endSessionUrl: null,
      configurationError: oidcError(error).message,
    };
  }

  const urls = {
    issuer,
    discoveryUrl: new URL(OIDC_ISSUER_PATHS.discovery, issuer).toString(),
    authorizationUrl: new URL(
      OIDC_ISSUER_PATHS.authorization,
      issuer
    ).toString(),
    tokenUrl: new URL(OIDC_ISSUER_PATHS.token, issuer).toString(),
    userinfoUrl: new URL(OIDC_ISSUER_PATHS.userinfo, issuer).toString(),
    jwksUrl: new URL(OIDC_ISSUER_PATHS.jwks, issuer).toString(),
    endSessionUrl: new URL(OIDC_ISSUER_PATHS.logout, issuer).toString(),
  };

  try {
    await publicJwks(env);

    return { ...urls, configured: true, configurationError: null };
  } catch (error) {
    return {
      ...urls,
      configured: false,
      configurationError: oidcError(error).message,
    };
  }
}

function adminSamlProvider(env: AppEnv["Bindings"]) {
  let urls: ReturnType<typeof samlPublicUrls>;

  try {
    urls = samlPublicUrls(env);
  } catch (error) {
    return {
      configured: false,
      entityId: null,
      metadataUrl: null,
      ssoUrl: null,
      certificatePem: null,
      certificateFingerprint: null,
      certificateExpiresAt: null,
      configurationError: samlError(error).message,
    };
  }

  const publicUrls = {
    entityId: urls.entityId,
    metadataUrl: urls.metadataUrl,
    ssoUrl: urls.ssoUrl,
  };

  try {
    const certificate = new X509Certificate(
      samlConfiguration(env).certificatePem
    );

    return {
      ...publicUrls,
      configured: true,
      certificatePem: certificate.toString(),
      certificateFingerprint: certificate.fingerprint256,
      certificateExpiresAt: new Date(certificate.validTo).toISOString(),
      configurationError: null,
    };
  } catch (error) {
    return {
      ...publicUrls,
      configured: false,
      certificatePem: null,
      certificateFingerprint: null,
      certificateExpiresAt: null,
      configurationError: samlError(error).message,
    };
  }
}

export const adminRoutes = new Hono<AppEnv>()
  .use("*", requireAuth, adminAccessGuard)
  // Every route that names a person: the person must exist, and the caller
  // may act on them (target-guard.ts).
  .use("/users/:id/*", guardUserTarget("id"))
  .use("/teams/person/:id/*", guardUserTarget("id"))
  // What an app's OAuth token needs for each section (auth/oauth-scopes.ts).
  .use("/state", oauthScope(PEOPLE_READ_SCOPE))
  .use("/users/*", oauthScope("admin.people"))
  // Acting on someone's administrator powers (a role, permissions, an access
  // link for someone not a plain invited member) also needs admin.access;
  // the routes check which (adminAccessRefusal).
  .use("/invitations", oauthScope("admin.people"))
  // Personal mailboxes are people's, team addresses teams'; the routes check which.
  .use("/mailboxes/*", oauthScopeAnyOf("admin.people", "admin.teams"))
  .use("/teams/*", oauthScope("admin.teams"))
  .use("/oidc-clients/*", oauthScope("admin.apps"))
  .use("/saml-applications/*", oauthScope("admin.apps"))
  .use("/webhooks/*", oauthScope("admin.webhooks"))
  .use("/branding/*", oauthScope(WORKSPACE_SCOPE))
  .use("/backups/*", oauthScope(WORKSPACE_SCOPE))
  // Ahead of every route, provisioning's included: apps declared in alchemy.run.ts are read-only here.
  .on(
    ["PATCH", "PUT", "DELETE", "POST"],
    ["/oidc-clients/:id", "/oidc-clients/:id/*"],
    rejectDeploymentManaged("oidc")
  )
  .on(
    ["PATCH", "PUT", "DELETE", "POST"],
    ["/saml-applications/:id", "/saml-applications/:id/*"],
    rejectDeploymentManaged("saml")
  )
  .get("/state", async (c) => {
    const db = createDb(c.env.DB);
    const permissions = new Set(requestPermissions(c));
    const canManageApps = permissions.has("manage_apps");

    const [
      unlistedDomains,
      userRows,
      mailboxRows,
      clientRows,
      clientAccessTeams,
      teamRows,
      teamMemberships,
      samlRows,
      samlAccessTeams,
    ] = await Promise.all([
      unlistedMailboxDomains(c.env.DB),
      db
        .select({
          id: users.id,
          name: users.name,
          avatarId: users.avatarId,
          role: users.role,
          status: users.status,
          permissions: users.permissions,
          createdAt: users.createdAt,
          personalEmail: mailboxAddressSql,
        })
        .from(users)
        .leftJoin(
          mailboxes,
          and(
            eq(mailboxes.ownerUserId, users.id),
            eq(mailboxes.isPrimary, true)
          )
        )
        .orderBy(desc(users.createdAt)),
      db
        .select({
          id: mailboxes.id,
          address: mailboxAddressSql,
          displayName: mailboxes.displayName,
          ownerUserId: mailboxes.ownerUserId,
          teamId: mailboxes.teamId,
          delivery: mailboxes.delivery,
          listPosting: mailboxes.listPosting,
          isPrimary: mailboxes.isPrimary,
          aliasOf: mailboxes.aliasOf,
          forwardTo: mailboxes.forwardTo,
          catchAll: mailboxes.catchAll,
          domain: mailboxes.domain,
          createdByUserId: mailboxes.createdByUserId,
          createdAt: mailboxes.createdAt,
          updatedAt: mailboxes.updatedAt,
        })
        .from(mailboxes)
        .orderBy(
          mailboxKindOrderSql,
          desc(mailboxes.isPrimary),
          mailboxes.displayName
        ),
      canManageApps
        ? db
            .select({
              id: oidcClients.id,
              name: oidcClients.name,
              clientType: oidcClients.clientType,
              redirectUris: oidcClients.redirectUris,
              postLogoutRedirectUris: oidcClients.postLogoutRedirectUris,
              backchannelLogoutUri: oidcClients.backchannelLogoutUri,
              allowedOrigins: oidcClients.allowedOrigins,
              allowedScopes: oidcClients.allowedScopes,
              trusted: oidcClients.trusted,
              enabled: oidcClients.enabled,
              requirePkce: oidcClients.requirePkce,
              managedBy: oidcClients.managedBy,
              lastUsedAt: oidcClients.lastUsedAt,
              createdAt: oidcClients.createdAt,
              updatedAt: oidcClients.updatedAt,
            })
            .from(oidcClients)
            // MCP clients register themselves and are managed by their users.
            .where(eq(oidcClients.registration, "admin"))
            .orderBy(oidcClients.name)
        : Promise.resolve([]),
      canManageApps
        ? db.select().from(oidcClientAccessTeams)
        : Promise.resolve([]),
      db.select().from(teams).orderBy(teams.name),
      db.select().from(teamMembers),
      canManageApps
        ? db
            .select({
              id: samlApplications.id,
              name: samlApplications.name,
              entityId: samlApplications.entityId,
              acsUrl: samlApplications.acsUrl,
              nameIdFormat: samlApplications.nameIdFormat,
              emailAttributeName: samlApplications.emailAttributeName,
              nameAttributeName: samlApplications.nameAttributeName,
              groupsAttributeName: samlApplications.groupsAttributeName,
              firstNameAttributeName: samlApplications.firstNameAttributeName,
              lastNameAttributeName: samlApplications.lastNameAttributeName,
              managedBy: samlApplications.managedBy,
              signResponse: samlApplications.signResponse,
              requireSignedAuthnRequests:
                samlApplications.requireSignedAuthnRequests,
              allowIdpInitiated: samlApplications.allowIdpInitiated,
              enabled: samlApplications.enabled,
              lastUsedAt: samlApplications.lastUsedAt,
              createdAt: samlApplications.createdAt,
              updatedAt: samlApplications.updatedAt,
            })
            .from(samlApplications)
            .orderBy(samlApplications.name)
        : Promise.resolve([]),
      canManageApps
        ? db.select().from(samlApplicationAccessTeams)
        : Promise.resolve([]),
    ]);

    const teamMembersById = groupByKey(
      teamMemberships,
      (membership) => membership.teamId
    );

    const clientAccessTeamsById = groupByKey(
      clientAccessTeams,
      (row) => row.clientId
    );

    const samlAccessTeamsById = groupByKey(
      samlAccessTeams,
      (row) => row.applicationId
    );

    const provisioning: Awaited<ReturnType<typeof provisioningSummaries>> =
      canManageApps ? await provisioningSummaries(db) : new Map();

    const samlProvider: AdminSamlProvider = adminSamlProvider(c.env);
    const oidcProvider: AdminOidcProvider = await adminOidcProvider(c.env);

    return c.json({
      ok: true as const,
      permissions: [...permissions],
      /** Everything a member can be given: core's permissions and the modules'. */
      availablePermissions: [...workspacePermissions()],
      /** Workspace scopes an administrator may let an app ask for, besides identity. */
      availableScopes: scopeInfo(workspaceScopeIds()),
      /** Mail domains (`mailDomains` in alchemy.run.ts), primary first: where new addresses may go. */
      mailDomains: configuredMailDomains(),
      /**
       * Domains of existing addresses that `mailDomains` no longer lists. Those
       * addresses keep working; no new address can be created on them.
       */
      unlistedMailDomains: unlistedDomains,
      users: userRows,
      mailboxes: mailboxRows.map((mailbox) => ({
        ...mailbox,
        kind: mailboxKind(mailbox.ownerUserId),
      })),
      teams: teamRows.map((team) => ({
        ...team,
        members: (teamMembersById.get(team.id) ?? []).map(
          ({ userId, canSend }) => ({ userId, canSend })
        ),
      })),
      oidcProvider,
      oidcClients: clientRows.map((client) => ({
        ...client,
        accessTeams: (clientAccessTeamsById.get(client.id) ?? []).map(
          ({ teamId, sentAs }) => ({ teamId, sentAs })
        ),
        provisioning: provisioning.get(`oidc:${client.id}`) ?? null,
      })),
      samlProvider,
      samlApplications: samlRows.map((application) => ({
        ...application,
        accessTeams: (samlAccessTeamsById.get(application.id) ?? []).map(
          ({ teamId, sentAs }) => ({ teamId, sentAs })
        ),
        provisioning: provisioning.get(`saml:${application.id}`) ?? null,
        launchUrl: samlProvider.entityId
          ? new URL(
              `/saml/launch/${application.id}`,
              samlProvider.entityId
            ).toString()
          : null,
      })),
    });
  })
  .route("/", userSessionAdminRoutes)
  .route("/", provisioningAdminRoutes)
  .route("/", samlApplicationAdminRoutes)
  .route("/", mailboxAdminRoutes)
  .route("/", peopleAdminRoutes)
  .route("/", oidcClientAdminRoutes)
  .route("/", teamAdminRoutes)
  .route("/", mcpClientAdminRoutes)
  .route("/webhooks", webhookAdminRoutes)
  .route("/branding", brandingAdminRoutes)
  .route("/backups", backupAdminRoutes)
  .use("/updates", mockDemoUpdates)
  .route("/updates", updateAdminRoutes);

function groupByKey<T>(items: T[], key: (item: T) => string) {
  const map = new Map<string, T[]>();

  for (const item of items) {
    const id = key(item);
    const list = map.get(id);

    if (list) list.push(item);
    else map.set(id, [item]);
  }

  return map;
}
