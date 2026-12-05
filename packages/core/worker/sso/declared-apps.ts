import { and, asc, eq, inArray, isNotNull, notInArray } from "drizzle-orm";

import { declaredSsoAppsSchema } from "../../shared/sso-declarations";
import type {
  DeclaredAccess,
  DeclaredSsoApp,
  DeclaredOidcClient,
  DeclaredSamlApp,
} from "../../shared/sso-declarations";
import { pkceRequired } from "../../shared/sso-defaults";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { violatesConstraintOn } from "../db/errors";
import {
  oidcClientAccessTeams,
  oidcClients,
  samlApplicationAccessTeams,
  samlApplications,
  scimConnections,
  teams,
  users,
} from "../db/schema";
import { declaredApplier } from "../lib/declared-sync";
import type { DeclaredOutcome } from "../lib/declared-sync";
import {
  clientChangeSessions,
  changedClientStatements,
  endOidcSessions,
  sendBackchannelLogouts,
} from "../oidc/backchannel-logout";
import type { BackchannelLogout } from "../oidc/backchannel-logout";
import { savedSamlAppStatements } from "../saml/app-statements";
import { ENTITY_ID_LOCKED_MESSAGE, entityIdLocked } from "../saml/entity-id";
import { saveScimConnection } from "../scim/sync";
import { accessChanged } from "./access";
import { oidcScopesProblem, samlCertificate } from "./app-checks";

/**
 * Keeps the apps declared in alchemy.run.ts (the SSO_APPS binding) in D1:
 * creates and updates them, and removes declared apps that were taken out.
 * Runs once per isolate on the sign-in and admin paths, and again at once
 * when a team a declaration can name changes (`reapplyDeclaredSsoApps`).
 */
const declaredApps = declaredApplier({
  source: (env) => env.SSO_APPS ?? "[]",
  apply: applyDeclarations,
});

/** Applies the declared apps: on deploy, and once the first administrator exists. */
export const applyDeclaredSsoApps = declaredApps.apply;

/** Rebinds the declared apps before the caller reconciles the team's access. */
export const reapplyDeclaredSsoApps = declaredApps.reapply;

/**
 * Saves one declared app and its provisioning, with what kept it from
 * applying in full (a team that doesn't exist); the SCIM connection that
 * changed needs a sync.
 */
async function applyDeclaredApp(
  db: Database,
  app: DeclaredSsoApp,
  ownerId: string
) {
  // As the admin API checks it; an app that fails stays as it was.
  const certificate = app.protocol === "saml" ? samlCertificate(app) : null;

  const problem =
    app.protocol === "oidc"
      ? oidcScopesProblem(app.scopes)
      : certificate && "problem" in certificate
        ? certificate.problem
        : null;

  if (problem) {
    return {
      problems: [`${app.name}: ${problem}`],
      changed: false,
      loggedOut: [],
    };
  }

  const access = await resolveTeams(db, app.access);
  let loggedOut: BackchannelLogout[] = [];
  let changed: boolean;

  if (app.protocol === "oidc") {
    const written = await upsertOidcClient(db, app, ownerId, access.teams);
    changed = written !== null;
    loggedOut = written ?? [];
  } else {
    const saved = await upsertSamlApp(
      db,
      app,
      ownerId,
      access.teams,
      certificate && "certificate" in certificate
        ? certificate.certificate
        : null
    );

    if (saved === "refused") {
      return {
        problems: [`${app.name}: another app already has its Entity ID`],
        changed: false,
        loggedOut,
      };
    }

    changed = saved === "saved";
  }

  const provisioned = await applyProvisioning(db, app);

  return {
    problems: access.missing.map(
      (team) =>
        `${app.name}: the team ${team} doesn't exist; create it in the workspace and deploy again`
    ),
    changed: changed || provisioned,
    loggedOut,
  };
}

async function applyDeclarations(
  env: Env,
  source: string,
  reapplying: boolean
) {
  const db = createDb(env.DB);
  const apps = declaredSsoAppsSchema.parse(JSON.parse(source));

  // Apps need an owner; until the first administrator exists nobody could sign in anyway.
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.status, "active")))
    .orderBy(asc(users.createdAt))
    .limit(1);

  if (!owner) {
    return { status: "waiting", problems: [] } satisfies DeclaredOutcome;
  }

  const problems: string[] = [];
  let changed = false;
  const loggedOut: BackchannelLogout[] = [];

  for (const app of apps) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- apps apply in declaration order, so of two that conflict (one SAML Entity ID) the later one is refused
    const result = await applyDeclaredApp(db, app, owner.id);

    problems.push(...result.problems);

    if (result.changed) changed = true;

    loggedOut.push(...result.loggedOut);
  }

  const oidcIds = apps
    .filter((app) => app.protocol === "oidc")
    .map((app) => app.id);

  const samlIds = apps
    .filter((app) => app.protocol === "saml")
    .map((app) => app.id);

  // Apps no longer declared go, and their sessions hear it.
  const removed = await db
    .select({ id: oidcClients.id })
    .from(oidcClients)
    .where(
      and(
        isNotNull(oidcClients.managedBy),
        ...(oidcIds.length ? [notInArray(oidcClients.id, oidcIds)] : [])
      )
    );

  for (const { id } of removed) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a deployment removes a handful of apps at once
    loggedOut.push(...(await endOidcSessions(db, { clientId: id })).logouts);
  }

  const [removedOidc, removedSaml] = await db.batch([
    db
      .delete(oidcClients)
      .where(
        and(
          isNotNull(oidcClients.managedBy),
          ...(oidcIds.length ? [notInArray(oidcClients.id, oidcIds)] : [])
        )
      )
      .returning({ id: oidcClients.id }),
    db
      .delete(samlApplications)
      .where(
        and(
          isNotNull(samlApplications.managedBy),
          ...(samlIds.length ? [notInArray(samlApplications.id, samlIds)] : [])
        )
      )
      .returning({ id: samlApplications.id }),
  ]);

  await sendBackchannelLogouts(env, loggedOut);

  // Only a change of the apps moves access: one that didn't apply in full
  // is tried every minute, and each try would sync every provisioned app.
  // A team change reconciles access after rebinding, even when no app changed.
  if (!reapplying && (changed || removedOidc.length || removedSaml.length)) {
    await accessChanged(env);
  }

  // A team created later reapplies them (access-changes.ts).
  return {
    status: problems.length ? "partial" : "applied",
    problems,
  } satisfies DeclaredOutcome;
}

type AccessTeam = { teamId: string; sentAs: string | null };

/** The teams that give access, by handle or the Everyone team, with their values for the app. */
async function resolveTeams(db: Database, access: DeclaredAccess) {
  if (access === "everyone") {
    const rows = await db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.everyone, true))
      .limit(1);

    return {
      teams: rows.map<AccessTeam>((row) => ({ teamId: row.id, sentAs: null })),
      missing: rows.length === 0 ? ["everyone"] : [],
    };
  }

  // Listed by handle, a team is sent to the app as its handle.
  const wanted: Record<string, string | null> = Array.isArray(access.teams)
    ? Object.fromEntries(access.teams.map((slug) => [slug, slug]))
    : access.teams;

  const rows = await db
    .select({ id: teams.id, slug: teams.slug })
    .from(teams)
    .where(inArray(teams.slug, Object.keys(wanted)));

  return {
    teams: rows.map<AccessTeam>((row) => ({
      teamId: row.id,
      sentAs: wanted[row.slug] ?? null,
    })),
    missing: Object.keys(wanted).filter(
      (slug) => !rows.some((row) => row.slug === slug)
    ),
  };
}

async function upsertOidcClient(
  db: Database,
  app: DeclaredOidcClient,
  ownerId: string,
  accessTeams: AccessTeam[]
) {
  const now = new Date();

  // A scope taken away is taken from what the app holds, as an
  // administrator's edit does: its tokens and grants go, and it asks again.
  const [existing] = await db
    .select()
    .from(oidcClients)
    .where(eq(oidcClients.id, app.id))
    .limit(1);

  const fields = {
    name: app.name,
    clientType: app.clientType,
    secretHash: app.secretHash,
    redirectUris: app.redirectUris,
    postLogoutRedirectUris: app.postLogoutRedirectUris,
    backchannelLogoutUri: app.backchannelLogoutUri,
    allowedOrigins: app.allowedOrigins,
    allowedScopes: app.scopes,
    trusted: app.trusted,
    requirePkce: pkceRequired(app),
    registration: "admin" as const,
    managedBy: "deployment" as const,
    enabled: true,
    updatedAt: now,
  };

  // Unchanged, nothing is written: declarations apply again on every deploy
  // and team change, and rewriting the app would drop its sign-ins in
  // flight each time.
  if (existing) {
    const currentTeams = await db
      .select({
        teamId: oidcClientAccessTeams.teamId,
        sentAs: oidcClientAccessTeams.sentAs,
      })
      .from(oidcClientAccessTeams)
      .where(eq(oidcClientAccessTeams.clientId, app.id));

    const { updatedAt: _now, ...wanted } = fields;

    const stored = {
      name: existing.name,
      clientType: existing.clientType,
      secretHash: existing.secretHash,
      redirectUris: existing.redirectUris,
      postLogoutRedirectUris: existing.postLogoutRedirectUris,
      backchannelLogoutUri: existing.backchannelLogoutUri,
      allowedOrigins: existing.allowedOrigins,
      allowedScopes: existing.allowedScopes,
      trusted: existing.trusted,
      requirePkce: existing.requirePkce,
      registration: existing.registration,
      managedBy: existing.managedBy,
      enabled: existing.enabled,
    };

    const byTeam = (list: AccessTeam[]) =>
      JSON.stringify(list.toSorted((a, b) => a.teamId.localeCompare(b.teamId)));

    const unchanged =
      JSON.stringify(stored) === JSON.stringify(wanted) &&
      byTeam(currentTeams) === byTeam(accessTeams);

    if (unchanged) return null;
  }

  const sessions = existing
    ? await clientChangeSessions(db, existing, fields)
    : null;

  await db.batch([
    db
      .insert(oidcClients)
      .values({
        id: app.id,
        ...fields,
        createdByUserId: ownerId,
        createdAt: now,
      })
      .onConflictDoUpdate({ target: oidcClients.id, set: fields }),
    ...changedClientStatements(db, app.id, accessTeams),
    ...(sessions?.statements ?? []),
  ]);

  return (await sessions?.after()) ?? [];
}

async function upsertSamlApp(
  db: Database,
  app: DeclaredSamlApp,
  ownerId: string,
  accessTeams: AccessTeam[],
  certificate: string | null
) {
  const now = new Date();

  const fields = {
    name: app.name,
    entityId: app.entityId,
    acsUrl: app.acsUrl,
    nameIdFormat: app.nameIdFormat,
    emailAttributeName: app.emailAttributeName,
    nameAttributeName: app.nameAttributeName,
    firstNameAttributeName: app.firstNameAttributeName,
    lastNameAttributeName: app.lastNameAttributeName,
    groupsAttributeName: app.groupsAttributeName,
    signResponse: app.signResponse,
    requireSignedAuthnRequests: app.requireSignedAuthnRequests,
    spSigningCertificate: certificate,
    allowIdpInitiated: app.allowIdpInitiated,
    managedBy: "deployment" as const,
    enabled: true,
  };

  // Unchanged, nothing is written: rewriting would drop its sign-ins in flight.
  const [existing] = await db
    .select()
    .from(samlApplications)
    .where(eq(samlApplications.id, app.id))
    .limit(1);

  if (existing) {
    const currentTeams = await db
      .select({
        teamId: samlApplicationAccessTeams.teamId,
        sentAs: samlApplicationAccessTeams.sentAs,
      })
      .from(samlApplicationAccessTeams)
      .where(eq(samlApplicationAccessTeams.applicationId, app.id));

    const byTeam = (list: readonly AccessTeam[]) =>
      JSON.stringify(list.toSorted((a, b) => a.teamId.localeCompare(b.teamId)));

    const stored = new Map(Object.entries(existing));

    const same = Object.entries(fields).every(
      ([key, value]) =>
        JSON.stringify(stored.get(key)) === JSON.stringify(value)
    );

    if (same && byTeam(currentTeams) === byTeam(accessTeams)) {
      return "unchanged";
    }
  }

  try {
    await db.batch(
      savedSamlAppStatements(
        db,
        {
          id: app.id,
          ...fields,
          createdByUserId: ownerId,
          createdAt: now,
          updatedAt: now,
        },
        accessTeams
      )
    );

    return "saved";
  } catch (error) {
    // Another app already has the Entity ID (one made in the admin UI, say).
    const taken = violatesConstraintOn(
      error,
      "saml_applications.entity_id",
      "UNIQUE"
    );

    if (!entityIdLocked(error) && !taken) throw error;
    // The app stays as it was; the other declarations still apply, and this
    // one is tried again on every sync until the conflict is resolved.
    console.error(
      `Declared SAML app ${app.id} (${app.name}) was not updated: ${
        taken
          ? `another SAML app has the Entity ID ${app.entityId}`
          : ENTITY_ID_LOCKED_MESSAGE
      }`
    );

    return "refused";
  }
}

/**
 * Stores a declared app's provisioning as the admin UI does (one SCIM
 * connection per app), or removes it when the declaration has none; people
 * already provisioned stay in the app then, as when it is removed by hand.
 * Whether it changed.
 */
async function applyProvisioning(db: Database, app: DeclaredSsoApp) {
  const owner =
    app.protocol === "oidc"
      ? { oidcClientId: app.id }
      : { samlApplicationId: app.id };

  if (app.provisioning) {
    return (await saveScimConnection(db, owner, app.provisioning)).changed;
  }

  const removed = await db
    .delete(scimConnections)
    .where(
      app.protocol === "oidc"
        ? eq(scimConnections.oidcClientId, app.id)
        : eq(scimConnections.samlApplicationId, app.id)
    )
    .returning({ id: scimConnections.id });

  return removed.length > 0;
}
