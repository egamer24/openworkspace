import { waitUntil } from "cloudflare:workers";
import {
  and,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  notExists,
  or,
  sql,
} from "drizzle-orm";

import { required } from "../../shared/invariant";
import { allowsEnough } from "../../shared/oidc";
import { avatarUrl } from "../auth/avatar";
import type { Database } from "../db/client";
import type { OidcAuditDetail } from "../db/json";
import { mailboxAddressSql } from "../db/mailboxes";
import {
  teamMembership,
  teams,
  mailboxes,
  oidcAccessTokens,
  oidcClientAssertions,
  oidcAuditEvents,
  oidcAuthorizationCodes,
  oidcAuthorizationRequests,
  oidcClientAccess,
  oidcClientAccessTeams,
  oidcClients,
  oidcGrants,
  oidcRefreshTokens,
  users,
} from "../db/schema";
import type { AppEnv } from "../env";
import { pokeEventAccess } from "../events/hub";
import { hashToken, randomToken } from "../lib/crypto";
import { createId } from "../lib/ids";
import { groupValues } from "../sso/access";
import { clientRules, registersRedirect } from "./client-rules";
import {
  ACCESS_TOKEN_TTL_MS,
  AUTHORIZATION_CODE_TTL_MS,
  AUTHORIZATION_REQUEST_TTL_MS,
  MAX_GROUP_CLAIMS,
  REFRESH_REUSE_GRACE_MS,
  REFRESH_TOKEN_TTL_MS,
} from "./constants";
import { OidcError, oidcError } from "./errors";
import { oidcIssuer, signIdToken } from "./keys";
import { coveredScopes } from "./scopes";

const ABANDONED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

export type OidcClient = typeof oidcClients.$inferSelect;

export async function findEnabledClient(db: Database, clientId: string) {
  const [client] = await db
    .select()
    .from(oidcClients)
    .where(and(eq(oidcClients.id, clientId), eq(oidcClients.enabled, true)))
    .limit(1);

  if (!client) throw new OidcError("invalid_request", "Unknown OIDC client");

  return client;
}

export async function assertUserCanUseClient(
  db: Database,
  client: OidcClient,
  userId: string
) {
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, "active")))
    .limit(1);

  if (!user) {
    throw new OidcError("access_denied", "User account is not active", 403);
  }

  const [access] = await db
    .select({ userId: oidcClientAccess.userId })
    .from(oidcClientAccess)
    .where(
      and(
        eq(oidcClientAccess.clientId, client.id),
        eq(oidcClientAccess.userId, userId)
      )
    )
    .limit(1);

  if (!access) {
    throw new OidcError(
      "access_denied",
      "You are not in a team that may use this application",
      403
    );
  }
}

/**
 * Of the scopes a request asked for, those this person may grant now
 * (oidc/scopes.ts); the rest are left out of what the app gets.
 */
export async function grantableScopes(
  db: Database,
  userId: string,
  scopes: readonly string[]
) {
  const [user] = await db
    .select({ role: users.role, permissions: users.permissions })
    .from(users)
    .where(and(eq(users.id, userId), eq(users.status, "active")))
    .limit(1);

  return user ? coveredScopes(user, scopes) : [];
}

/** A person's standing answer to an app: the scopes they allowed and those they declined. */
export type OidcGrant = { scopes: string[]; declinedScopes: string[] };

export async function findGrant(
  db: Database,
  clientId: string,
  userId: string
) {
  const [grant] = await db
    .select({
      scopes: oidcGrants.scopes,
      declinedScopes: oidcGrants.declinedScopes,
    })
    .from(oidcGrants)
    .where(
      and(eq(oidcGrants.clientId, clientId), eq(oidcGrants.userId, userId))
    )
    .limit(1);

  const found: OidcGrant | null = grant ?? null;

  return found;
}

/** Whether the person already answered for each of `scopes`, allowing or declining it. */
export function grantDecides(grant: OidcGrant | null, scopes: string[]) {
  return Boolean(
    grant &&
    scopes.every(
      (scope) =>
        grant.scopes.includes(scope) || grant.declinedScopes.includes(scope)
    )
  );
}

/** Of `scopes`, those the person did not decline: what a request that skips consent gets. */
function withoutDeclined(grant: OidcGrant | null, scopes: string[]) {
  return scopes.filter((scope) => !grant?.declinedScopes.includes(scope));
}

/**
 * Whether a request may skip the consent screen: the person did not ask to
 * see it, and the client's rules let it (`consentMaySkip`) with every scope
 * it may get already answered. Its code then carries what the person did
 * not decline.
 */
export function consentSkip(
  client: OidcClient,
  input: {
    requested: readonly string[];
    grantable: string[];
    grant: OidcGrant | null;
  }
) {
  const skips = clientRules(client).consentMaySkip(
    input.requested,
    grantDecides(input.grant, input.grantable)
  );

  return skips ? withoutDeclined(input.grant, input.grantable) : null;
}

export async function createAuthorizationRequest(
  db: Database,
  input: {
    clientId: string;
    userId: string;
    redirectUri: string;
    scopes: string[];
    resource: string | null;
    state?: string | null;
    nonce?: string | null;
    codeChallenge: string;
    authTime: Date;
  }
) {
  const id = createId("req");
  const now = new Date();
  await db.insert(oidcAuthorizationRequests).values({
    id,
    ...input,
    status: "awaiting_consent",
    forceConsent: true,
    state: input.state ?? null,
    nonce: input.nonce ?? null,
    expiresAt: new Date(now.getTime() + AUTHORIZATION_REQUEST_TTL_MS),
    createdAt: now,
  });

  return id;
}

export async function getAuthorizationRequest(
  db: Database,
  requestId: string,
  userId: string
) {
  const [request] = await db
    .select({
      id: oidcAuthorizationRequests.id,
      clientId: oidcAuthorizationRequests.clientId,
      clientName: oidcClients.name,
      clientRegistration: oidcClients.registration,
      redirectUri: oidcAuthorizationRequests.redirectUri,
      scopes: oidcAuthorizationRequests.scopes,
      resource: oidcAuthorizationRequests.resource,
      expiresAt: oidcAuthorizationRequests.expiresAt,
    })
    .from(oidcAuthorizationRequests)
    .innerJoin(
      oidcClients,
      eq(oidcAuthorizationRequests.clientId, oidcClients.id)
    )
    .where(
      and(
        eq(oidcAuthorizationRequests.id, requestId),
        eq(oidcAuthorizationRequests.userId, userId),
        eq(oidcAuthorizationRequests.status, "awaiting_consent"),
        gt(oidcAuthorizationRequests.expiresAt, new Date()),
        eq(oidcClients.enabled, true)
      )
    )
    .limit(1);

  if (!request) {
    throw new OidcError(
      "invalid_request",
      "Authorization request is invalid or expired"
    );
  }

  return request;
}

export async function finishAuthorizationRequest(
  env: Env,
  db: Database,
  input: {
    requestId: string;
    userId: string;
    /** The scopes the person allowed, or null when they denied the request. */
    allowed: string[] | null;
  }
) {
  if (input.allowed) {
    await assertChoice(db, { ...input, allowed: input.allowed });
  }

  const [request] = await db
    .delete(oidcAuthorizationRequests)
    .where(
      and(
        eq(oidcAuthorizationRequests.id, input.requestId),
        eq(oidcAuthorizationRequests.userId, input.userId),
        eq(oidcAuthorizationRequests.status, "awaiting_consent"),
        gt(oidcAuthorizationRequests.expiresAt, new Date())
      )
    )
    .returning();

  if (!request) {
    throw new OidcError(
      "invalid_request",
      "Authorization request is invalid or expired"
    );
  }

  // Either answer goes to the redirect only while the app is on and still
  // registers it; otherwise it ends on the error page.
  const client = await findEnabledClient(db, request.clientId);

  if (!registersRedirect(client.redirectUris, request.redirectUri)) {
    throw new OidcError(
      "invalid_request",
      "The registered redirect URI has changed"
    );
  }

  if (!input.allowed) {
    await insertOidcAudit(db, {
      eventType: "authorization.denied",
      subjectUserId: input.userId,
      clientId: request.clientId,
    });

    return authorizationErrorRedirect(
      request.redirectUri,
      "access_denied",
      request.state
    );
  }

  // The app still sends people back here, so whatever fails now goes back
  // to it as an OAuth error (RFC 6749 4.1.2.1) rather than leave it waiting
  // for an answer that never comes.
  try {
    return await approveAuthorizationRequest(
      env,
      db,
      client,
      { ...request, userId: input.userId },
      input.allowed
    );
  } catch (error) {
    const failed = oidcError(error);

    return authorizationErrorRedirect(
      request.redirectUri,
      failed.code,
      request.state,
      failed.message
    );
  }
}

/**
 * Refuses, before the request is used, an answer the consent screen cannot
 * give: a scope the app did not ask for, or none it can work with
 * (`allowsEnough`) of those the person may grant.
 */
async function assertChoice(
  db: Database,
  input: { requestId: string; userId: string; allowed: string[] }
) {
  const [request] = await db
    .select({ scopes: oidcAuthorizationRequests.scopes })
    .from(oidcAuthorizationRequests)
    .where(
      and(
        eq(oidcAuthorizationRequests.id, input.requestId),
        eq(oidcAuthorizationRequests.userId, input.userId)
      )
    )
    .limit(1);

  // A missing request is refused as such when it is used.
  if (!request) return;

  if (input.allowed.some((scope) => !request.scopes.includes(scope))) {
    throw new OidcError(
      "invalid_scope",
      "Only scopes the app asked for can be allowed"
    );
  }

  const offered = await grantableScopes(db, input.userId, request.scopes);

  if (!allowsEnough(offered, input.allowed)) {
    throw new OidcError(
      "invalid_scope",
      "Allow at least one permission besides signing in and staying connected"
    );
  }
}

/**
 * An approved request's consent and code, once its app is known to take the
 * answer. The person allowed `allowed` of the scopes it asked for, and
 * declined the rest; `openid` is not a choice. The grant remembers both, on
 * top of what they answered before.
 */
async function approveAuthorizationRequest(
  env: Env,
  db: Database,
  client: OidcClient,
  request: typeof oidcAuthorizationRequests.$inferSelect & { userId: string },
  allowed: readonly string[]
) {
  if (!request.authTime) {
    throw new OidcError(
      "invalid_request",
      "Authorization request has no authentication time"
    );
  }

  await assertUserCanUseClient(db, client, request.userId);

  const requested = clientRules(client).requestedScopes(request.scopes);

  // What the person may not grant was shown to them as unavailable, and is left out.
  const available = await grantableScopes(db, request.userId, requested);

  const scopes = available.filter(
    (scope) => scope === "openid" || allowed.includes(scope)
  );

  const declined = available.filter((scope) => !scopes.includes(scope));

  if (!scopes.length) {
    throw new OidcError("access_denied", "No permission was allowed");
  }

  const now = new Date();
  const existingGrant = await findGrant(db, request.clientId, request.userId);

  const grantedScopes = [
    ...new Set([
      ...(existingGrant?.scopes ?? []).filter(
        (scope) => !declined.includes(scope)
      ),
      ...scopes,
    ]),
  ];

  // Taking back what the app held ends its tokens, so the narrower set
  // applies at once; the app signs in again for it.
  const narrowed = existingGrant?.scopes.some((scope) =>
    declined.includes(scope)
  );

  if (narrowed) {
    await db.batch([
      db
        .update(oidcRefreshTokens)
        .set({ revokedAt: now })
        .where(
          and(
            eq(oidcRefreshTokens.clientId, request.clientId),
            eq(oidcRefreshTokens.userId, request.userId),
            isNull(oidcRefreshTokens.revokedAt)
          )
        ),
      db
        .delete(oidcAccessTokens)
        .where(
          and(
            eq(oidcAccessTokens.clientId, request.clientId),
            eq(oidcAccessTokens.userId, request.userId)
          )
        ),
    ]);
  }

  const declinedScopes = [
    ...new Set([
      ...(existingGrant?.declinedScopes ?? []).filter(
        (scope) => !scopes.includes(scope)
      ),
      ...declined,
    ]),
  ];

  await db
    .insert(oidcGrants)
    .values({
      clientId: request.clientId,
      userId: request.userId,
      scopes: grantedScopes,
      declinedScopes,
      grantedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [oidcGrants.clientId, oidcGrants.userId],
      set: { scopes: grantedScopes, declinedScopes, updatedAt: now },
    });

  // Its open event streams may have lost what they listen to.
  if (narrowed) waitUntil(pokeEventAccess(env));

  const redirectTo = await issueAuthorizationCode(db, {
    ...request,
    scopes,
    authTime: request.authTime,
  });

  await insertOidcAudit(db, {
    eventType: "authorization.approved",
    subjectUserId: request.userId,
    clientId: request.clientId,
    detail: { scopes: grantedScopes },
  });

  return redirectTo;
}

export async function authenticatedAuthorizationRequest(
  db: Database,
  requestId: string,
  userId: string
) {
  const [request] = await db
    .select()
    .from(oidcAuthorizationRequests)
    .where(
      and(
        eq(oidcAuthorizationRequests.id, requestId),
        eq(oidcAuthorizationRequests.userId, userId),
        eq(oidcAuthorizationRequests.status, "authenticated"),
        gt(oidcAuthorizationRequests.expiresAt, new Date())
      )
    )
    .limit(1);

  if (!request?.userId || !request.authTime) {
    throw new OidcError(
      "invalid_request",
      "Authorization transaction is invalid or expired"
    );
  }

  return {
    ...request,
    userId: request.userId,
    authTime: request.authTime,
  };
}

export async function resumeAuthorizationRequest(
  db: Database,
  request: Awaited<ReturnType<typeof authenticatedAuthorizationRequest>>
) {
  const client = await findEnabledClient(db, request.clientId);

  if (!registersRedirect(client.redirectUris, request.redirectUri)) {
    throw new OidcError(
      "invalid_request",
      "The registered redirect URI has changed"
    );
  }

  await assertUserCanUseClient(db, client, request.userId);

  const scopes = await grantableScopes(
    db,
    request.userId,
    clientRules(client).requestedScopes(request.scopes)
  );

  const skipped = consentSkip(client, {
    requested: request.scopes,
    grantable: scopes,
    grant: await findGrant(db, client.id, request.userId),
  });

  if (!request.forceConsent && skipped) {
    const [consumed] = await db
      .delete(oidcAuthorizationRequests)
      .where(
        and(
          eq(oidcAuthorizationRequests.id, request.id),
          eq(oidcAuthorizationRequests.status, "authenticated")
        )
      )
      .returning({ id: oidcAuthorizationRequests.id });

    if (!consumed) {
      throw new OidcError(
        "invalid_request",
        "Authorization transaction was already used"
      );
    }

    return issueAuthorizationCode(db, { ...request, scopes: skipped });
  }

  const [continued] = await db
    .update(oidcAuthorizationRequests)
    .set({ status: "awaiting_consent" })
    .where(
      and(
        eq(oidcAuthorizationRequests.id, request.id),
        eq(oidcAuthorizationRequests.status, "authenticated")
      )
    )
    .returning({ id: oidcAuthorizationRequests.id });

  if (!continued) {
    throw new OidcError(
      "invalid_request",
      "Authorization transaction was already used"
    );
  }

  return `/oidc/consent/${encodeURIComponent(request.id)}`;
}

export async function issueAuthorizationCode(
  db: Database,
  input: {
    clientId: string;
    userId: string;
    redirectUri: string;
    scopes: string[];
    resource: string | null;
    state?: string | null;
    nonce?: string | null;
    codeChallenge: string;
    authTime: Date;
  }
) {
  const code = randomToken();
  const now = new Date();
  await db.insert(oidcAuthorizationCodes).values({
    tokenHash: await hashToken(code),
    clientId: input.clientId,
    userId: input.userId,
    redirectUri: input.redirectUri,
    scopes: input.scopes,
    resource: input.resource,
    nonce: input.nonce ?? null,
    codeChallenge: input.codeChallenge,
    authTime: input.authTime,
    expiresAt: new Date(now.getTime() + AUTHORIZATION_CODE_TTL_MS),
    createdAt: now,
  });
  const target = new URL(input.redirectUri);
  target.searchParams.set("code", code);

  if (input.state) target.searchParams.set("state", input.state);

  return target.toString();
}

export function authorizationErrorRedirect(
  redirectUri: string,
  code: string,
  state?: string | null,
  description?: string
) {
  const target = new URL(redirectUri);
  target.searchParams.set("error", code);

  if (state) target.searchParams.set("state", state);

  if (description) target.searchParams.set("error_description", description);

  return target.toString();
}

export async function exchangeAuthorizationCode(
  db: Database,
  env: AppEnv["Bindings"],
  input: {
    code: string;
    client: OidcClient;
    redirectUri: string;
    codeVerifier: string;
    /** The resource the token request names, if it names one. */
    resource: string | null;
  }
) {
  const tokenHash = await hashToken(input.code);

  const [authorizationCode] = await db
    .select()
    .from(oidcAuthorizationCodes)
    .where(
      and(
        eq(oidcAuthorizationCodes.tokenHash, tokenHash),
        eq(oidcAuthorizationCodes.clientId, input.client.id)
      )
    )
    .limit(1);

  if (!authorizationCode) {
    throw new OidcError(
      "invalid_grant",
      "Authorization code is invalid or expired"
    );
  }

  if (authorizationCode.usedAt) {
    await revokeAuthorizationCodeIssuance(env, db, authorizationCode);
    throw new OidcError("invalid_grant", "Authorization code was already used");
  }

  if (authorizationCode.expiresAt <= new Date()) {
    throw new OidcError(
      "invalid_grant",
      "Authorization code is invalid or expired"
    );
  }

  if (authorizationCode.redirectUri !== input.redirectUri) {
    throw new OidcError("invalid_grant", "Redirect URI does not match");
  }

  if (!registersRedirect(input.client.redirectUris, input.redirectUri)) {
    throw new OidcError(
      "invalid_grant",
      "Redirect URI is no longer registered"
    );
  }

  // An empty challenge means the app was allowed to skip PKCE; a verifier
  // sent anyway is refused so a stolen code cannot be downgraded (RFC 9700).
  if (authorizationCode.codeChallenge === "") {
    if (input.codeVerifier) {
      throw new OidcError(
        "invalid_grant",
        "PKCE was not used for this authorization code"
      );
    }
  } else if (
    !input.codeVerifier ||
    (await hashToken(input.codeVerifier)) !== authorizationCode.codeChallenge
  ) {
    throw new OidcError("invalid_grant", "PKCE verification failed");
  }

  assertSameResource(authorizationCode.resource, input.resource);

  const scopes = clientRules(input.client).grantedScopes(
    authorizationCode.scopes
  );

  await assertUserCanUseClient(db, input.client, authorizationCode.userId);

  const prepared = await prepareTokenSet(db, env, {
    client: input.client,
    userId: authorizationCode.userId,
    scopes,
    resource: authorizationCode.resource,
    authTime: authorizationCode.authTime,
    nonce: authorizationCode.nonce,
  });

  const [consumed] = await db.batch([
    db
      .update(oidcAuthorizationCodes)
      .set({
        usedAt: prepared.now,
        issuedAccessTokenHash: prepared.accessTokenValues.tokenHash,
        issuedRefreshFamilyId: prepared.accessTokenValues.familyId,
      })
      .where(
        and(
          eq(oidcAuthorizationCodes.tokenHash, tokenHash),
          eq(oidcAuthorizationCodes.clientId, input.client.id),
          isNull(oidcAuthorizationCodes.usedAt),
          gt(oidcAuthorizationCodes.expiresAt, prepared.now)
        )
      )
      .returning({ tokenHash: oidcAuthorizationCodes.tokenHash }),
    conditionalTokenInsert(db, {
      table: "access",
      values: prepared.accessTokenValues,
      from: "authorization_code",
      codeHash: tokenHash,
      accessTokenHash: prepared.accessTokenValues.tokenHash,
    }),
    ...(prepared.refreshTokenValues
      ? [
          conditionalTokenInsert(db, {
            table: "refresh",
            values: prepared.refreshTokenValues,
            from: "authorization_code",
            codeHash: tokenHash,
            accessTokenHash: prepared.accessTokenValues.tokenHash,
          }),
        ]
      : []),
  ]);

  if (consumed.length === 0) {
    const [current] = await db
      .select()
      .from(oidcAuthorizationCodes)
      .where(eq(oidcAuthorizationCodes.tokenHash, tokenHash))
      .limit(1);

    if (current?.usedAt) {
      await revokeAuthorizationCodeIssuance(env, db, current);
      throw new OidcError(
        "invalid_grant",
        "Authorization code was already used"
      );
    }

    throw new OidcError(
      "invalid_grant",
      "Authorization code is invalid or expired"
    );
  }

  await recordTokenUsage(db, {
    clientId: input.client.id,
    userId: authorizationCode.userId,
    scopes,
    now: prepared.now,
  });

  return prepared.response;
}

/**
 * RFC 8707: a token request may name the resource again, and then it must be
 * the one authorized; the token is always for that one.
 */
function assertSameResource(
  authorized: string | null,
  requested: string | null
) {
  if (requested !== null && requested !== authorized) {
    throw new OidcError(
      "invalid_target",
      "resource is not the one this grant is for"
    );
  }
}

/** The OpenID Connect claims the granted scopes release. */
type IdentityClaims = {
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  picture?: string;
  email?: string;
  email_verified?: boolean;
  groups?: string[];
};

/**
 * `given_name` and `family_name` from a name of two or more words: the
 * first word, and the rest. A one-word name is left as `name` alone.
 */
export function nameParts(name: string) {
  const [given, ...rest] = name.trim().split(/\s+/u);

  if (!given || !rest.length) return {};

  return { given_name: given, family_name: rest.join(" ") };
}

async function identityClaims(
  db: Database,
  input: {
    clientId: string;
    userId: string;
    scopes: string[];
    /** The issuer's origin, where the `picture` is served. */
    origin: string;
  }
) {
  const [identity] = await db
    .select({
      name: users.name,
      id: users.id,
      avatarId: users.avatarId,
      email: mailboxAddressSql,
    })
    .from(users)
    .innerJoin(
      mailboxes,
      and(eq(mailboxes.ownerUserId, users.id), eq(mailboxes.isPrimary, true))
    )
    .where(and(eq(users.id, input.userId), eq(users.status, "active")))
    .limit(1);

  if (!identity) {
    throw new OidcError("invalid_grant", "User identity is unavailable");
  }

  const claims: IdentityClaims = {};

  if (input.scopes.includes("profile")) {
    claims.name = identity.name;
    Object.assign(claims, nameParts(identity.name));
    const picture = avatarUrl(input.origin, identity);

    if (picture) claims.picture = picture;
  }

  if (input.scopes.includes("email")) {
    claims.email = identity.email;
    claims.email_verified = true;

    // The username apps such as Outline read; the address, so only with it.
    if (input.scopes.includes("profile")) {
      claims.preferred_username = identity.email;
    }
  }

  if (input.scopes.includes("groups")) {
    const rows = await db
      .select({
        slug: teams.slug,
        everyone: teams.everyone,
        sentAs: oidcClientAccessTeams.sentAs,
      })
      .from(teamMembership)
      .innerJoin(
        oidcClientAccessTeams,
        and(
          eq(oidcClientAccessTeams.teamId, teamMembership.teamId),
          eq(oidcClientAccessTeams.clientId, input.clientId)
        )
      )
      .innerJoin(teams, eq(teams.id, teamMembership.teamId))
      .where(eq(teamMembership.userId, input.userId))
      .limit(MAX_GROUP_CLAIMS + 1);

    const groups = groupValues(rows);

    if (rows.length > MAX_GROUP_CLAIMS) {
      throw new OidcError(
        "server_error",
        "Group claim exceeds the configured limit",
        500
      );
    }

    claims.groups = groups;
  }

  return claims;
}

/** RFC 6749 §5.1: an ID token with `openid`, a refresh token with `offline_access`. */
type TokenResponse = {
  token_type: "Bearer";
  access_token: string;
  expires_in: number;
  scope: string;
  id_token?: string;
  refresh_token?: string;
};

type PreparedRefreshTokenValues = {
  tokenHash: string;
  familyId: string;
  clientId: string;
  userId: string;
  scopes: string[];
  resource: string | null;
  authTime: Date;
  expiresAt: Date;
  createdAt: Date;
};

async function prepareTokenSet(
  db: Database,
  env: AppEnv["Bindings"],
  input: {
    client: OidcClient;
    userId: string;
    scopes: string[];
    resource: string | null;
    authTime: Date;
    nonce?: string | null;
    familyId?: string;
  }
) {
  // Plain OAuth clients (MCP) get no ID token; it needs the openid scope.
  const idToken = input.scopes.includes("openid")
    ? await signIdToken(env, {
        clientId: input.client.id,
        userId: input.userId,
        authTime: input.authTime,
        nonce: input.nonce,
        claims: await identityClaims(db, {
          clientId: input.client.id,
          userId: input.userId,
          scopes: input.scopes,
          origin: oidcIssuer(env),
        }),
      })
    : null;

  const now = new Date();
  const accessToken = randomToken();
  const accessExpiresAt = new Date(now.getTime() + ACCESS_TOKEN_TTL_MS);
  const familyId = input.familyId ?? createId("fam");

  const accessTokenValues = {
    tokenHash: await hashToken(accessToken),
    familyId,
    clientId: input.client.id,
    userId: input.userId,
    scopes: input.scopes,
    resource: input.resource,
    authTime: input.authTime,
    expiresAt: accessExpiresAt,
    createdAt: now,
  };

  let refreshToken: string | undefined;
  let refreshTokenValues: PreparedRefreshTokenValues | undefined;

  if (input.scopes.includes("offline_access")) {
    refreshToken = randomToken();
    refreshTokenValues = {
      tokenHash: await hashToken(refreshToken),
      familyId,
      clientId: input.client.id,
      userId: input.userId,
      scopes: input.scopes,
      resource: input.resource,
      authTime: input.authTime,
      expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
      createdAt: now,
    };
  }

  const response: TokenResponse = {
    token_type: "Bearer",
    access_token: accessToken,
    expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    scope: input.scopes.join(" "),
  };

  if (idToken) response.id_token = idToken;

  if (refreshToken) response.refresh_token = refreshToken;

  return { now, accessTokenValues, refreshTokenValues, response };
}

function accessTokenSelectColumns(
  values: Awaited<ReturnType<typeof prepareTokenSet>>["accessTokenValues"]
) {
  return {
    tokenHash: sql<string>`${values.tokenHash}`.as("token_hash"),
    familyId: sql<string>`${values.familyId}`.as("family_id"),
    clientId: sql<string>`${values.clientId}`.as("client_id"),
    userId: sql<string>`${values.userId}`.as("user_id"),
    scopes: sql<string[]>`${JSON.stringify(values.scopes)}`.as("scopes"),
    resource: sql<string | null>`${values.resource}`.as("resource"),
    authTime: sql<Date>`${values.authTime.getTime()}`.as("auth_time"),
    expiresAt: sql<Date>`${values.expiresAt.getTime()}`.as("expires_at"),
    createdAt: sql<Date>`${values.createdAt.getTime()}`.as("created_at"),
  };
}

function refreshTokenSelectColumns(
  values: NonNullable<
    Awaited<ReturnType<typeof prepareTokenSet>>["refreshTokenValues"]
  >
) {
  return {
    tokenHash: sql<string>`${values.tokenHash}`.as("token_hash"),
    familyId: sql<string>`${values.familyId}`.as("family_id"),
    clientId: sql<string>`${values.clientId}`.as("client_id"),
    userId: sql<string>`${values.userId}`.as("user_id"),
    scopes: sql<string[]>`${JSON.stringify(values.scopes)}`.as("scopes"),
    resource: sql<string | null>`${values.resource}`.as("resource"),
    authTime: sql<Date>`${values.authTime.getTime()}`.as("auth_time"),
    expiresAt: sql<Date>`${values.expiresAt.getTime()}`.as("expires_at"),
    usedAt: sql<Date | null>`NULL`.as("used_at"),
    revokedAt: sql<Date | null>`NULL`.as("revoked_at"),
    replacedByTokenHash: sql<string | null>`NULL`.as("replaced_by_token_hash"),
    createdAt: sql<Date>`${values.createdAt.getTime()}`.as("created_at"),
  };
}

function conditionalTokenInsert(
  db: Database,
  input:
    | {
        table: "access";
        values: Awaited<
          ReturnType<typeof prepareTokenSet>
        >["accessTokenValues"];
        from: "refresh_rotation";
        previousTokenHash: string;
        replacementTokenHash: string;
      }
    | {
        table: "refresh";
        values: NonNullable<
          Awaited<ReturnType<typeof prepareTokenSet>>["refreshTokenValues"]
        >;
        from: "refresh_rotation";
        previousTokenHash: string;
        replacementTokenHash: string;
      }
    | {
        table: "access";
        values: Awaited<
          ReturnType<typeof prepareTokenSet>
        >["accessTokenValues"];
        from: "authorization_code";
        codeHash: string;
        accessTokenHash: string;
      }
    | {
        table: "refresh";
        values: NonNullable<
          Awaited<ReturnType<typeof prepareTokenSet>>["refreshTokenValues"]
        >;
        from: "authorization_code";
        codeHash: string;
        accessTokenHash: string;
      }
) {
  const source =
    input.from === "refresh_rotation"
      ? oidcRefreshTokens
      : oidcAuthorizationCodes;

  // The row that issues the tokens; without it the insert must select nothing.
  const gate = required(
    input.from === "refresh_rotation"
      ? and(
          eq(oidcRefreshTokens.tokenHash, input.previousTokenHash),
          eq(oidcRefreshTokens.replacedByTokenHash, input.replacementTokenHash)
        )
      : and(
          eq(oidcAuthorizationCodes.tokenHash, input.codeHash),
          eq(
            oidcAuthorizationCodes.issuedAccessTokenHash,
            input.accessTokenHash
          ),
          ...(input.table === "refresh"
            ? [
                eq(
                  oidcAuthorizationCodes.issuedRefreshFamilyId,
                  input.values.familyId
                ),
              ]
            : [])
        ),
    "and() of defined conditions is a condition"
  );

  if (input.table === "access") {
    return db
      .insert(oidcAccessTokens)
      .select(
        db
          .select(accessTokenSelectColumns(input.values))
          .from(source)
          .where(gate)
      );
  }

  return db
    .insert(oidcRefreshTokens)
    .select(
      db
        .select(refreshTokenSelectColumns(input.values))
        .from(source)
        .where(gate)
    );
}

async function revokeAuthorizationCodeIssuance(
  env: Env,
  db: Database,
  code: {
    clientId: string;
    issuedAccessTokenHash: string | null;
    issuedRefreshFamilyId: string | null;
  }
) {
  if (code.issuedRefreshFamilyId) {
    await revokeTokenFamily(env, db, code.issuedRefreshFamilyId);

    return;
  }

  if (code.issuedAccessTokenHash) {
    await db
      .delete(oidcAccessTokens)
      .where(
        and(
          eq(oidcAccessTokens.tokenHash, code.issuedAccessTokenHash),
          eq(oidcAccessTokens.clientId, code.clientId)
        )
      );
    waitUntil(pokeEventAccess(env));
  }
}

/**
 * Whether a rotated refresh token is still within its reuse grace at `now`;
 * the same comparison as `issueWithinReuseGrace`'s insert.
 */
function withinReuseGrace(usedAt: Date, now: Date) {
  return now.getTime() - usedAt.getTime() < REFRESH_REUSE_GRACE_MS;
}

/**
 * A refresh token used again within `REFRESH_REUSE_GRACE_MS` of its
 * rotation (a retried or parallel refresh): a new pair in the same family,
 * beside the one the first use got, so none of the callers is signed out.
 * Only while the token is still within the grace and its family isn't
 * revoked, checked in the insert itself; otherwise it is reuse after all.
 */
async function issueWithinReuseGrace(
  env: Env,
  db: Database,
  client: OidcClient,
  stored: typeof oidcRefreshTokens.$inferSelect,
  prepared: Awaited<ReturnType<typeof prepareTokenSet>>,
  now: Date
) {
  const refreshValues = required(
    prepared.refreshTokenValues,
    "A refresh token's scopes produce a replacement"
  );

  const gate = and(
    eq(oidcRefreshTokens.tokenHash, stored.tokenHash),
    isNull(oidcRefreshTokens.revokedAt),
    gt(
      oidcRefreshTokens.usedAt,
      new Date(now.getTime() - REFRESH_REUSE_GRACE_MS)
    )
  );

  const [, issued] = await db.batch([
    db
      .insert(oidcAccessTokens)
      .select(
        db
          .select(accessTokenSelectColumns(prepared.accessTokenValues))
          .from(oidcRefreshTokens)
          .where(gate)
      ),
    db
      .insert(oidcRefreshTokens)
      .select(
        db
          .select(refreshTokenSelectColumns(refreshValues))
          .from(oidcRefreshTokens)
          .where(gate)
      )
      .returning({ tokenHash: oidcRefreshTokens.tokenHash }),
  ]);

  if (!issued.length) {
    await revokeTokenFamily(env, db, stored.familyId);
    throw new OidcError("invalid_grant", "Refresh token was already used");
  }

  await recordTokenUsage(db, {
    clientId: client.id,
    userId: stored.userId,
    scopes: stored.scopes,
    now: prepared.now,
  });

  return prepared.response;
}

/** Revokes a token family; an event stream opened with one of its tokens ends now. */
async function revokeTokenFamily(env: Env, db: Database, familyId: string) {
  await db.batch([
    db
      .update(oidcRefreshTokens)
      .set({ revokedAt: new Date() })
      .where(eq(oidcRefreshTokens.familyId, familyId)),
    db.delete(oidcAccessTokens).where(eq(oidcAccessTokens.familyId, familyId)),
  ]);
  waitUntil(pokeEventAccess(env));
}

async function recordTokenUsage(
  db: Database,
  input: {
    clientId: string;
    userId: string;
    scopes: string[];
    now: Date;
  }
) {
  try {
    await db.batch([
      db
        .update(oidcClients)
        .set({ lastUsedAt: input.now, updatedAt: input.now })
        .where(eq(oidcClients.id, input.clientId)),
      insertOidcAudit(db, {
        eventType: "token.issued",
        subjectUserId: input.userId,
        clientId: input.clientId,
        detail: { scopes: input.scopes },
      }),
    ]);
  } catch (error) {
    console.error("Could not record OIDC token usage", error);
  }
}

export async function exchangeRefreshToken(
  db: Database,
  env: AppEnv["Bindings"],
  input: {
    refreshToken: string;
    client: OidcClient;
    resource: string | null;
  }
) {
  const tokenHash = await hashToken(input.refreshToken);
  // One moment for the grace: the check here and the insert's agree.
  const now = new Date();

  const [stored] = await db
    .select()
    .from(oidcRefreshTokens)
    .where(
      and(
        eq(oidcRefreshTokens.tokenHash, tokenHash),
        eq(oidcRefreshTokens.clientId, input.client.id)
      )
    )
    .limit(1);

  if (!stored) throw new OidcError("invalid_grant", "Refresh token is invalid");

  if (stored.expiresAt <= new Date()) {
    throw new OidcError("invalid_grant", "Refresh token is expired");
  }

  if (
    stored.revokedAt ||
    (stored.usedAt && !withinReuseGrace(stored.usedAt, now))
  ) {
    await revokeTokenFamily(env, db, stored.familyId);
    throw new OidcError("invalid_grant", "Refresh token reuse was detected");
  }

  assertSameResource(stored.resource, input.resource);
  await assertUserCanUseClient(db, input.client, stored.userId);
  clientRules(input.client).grantedScopes(stored.scopes);

  const prepared = await prepareTokenSet(db, env, {
    client: input.client,
    userId: stored.userId,
    scopes: stored.scopes,
    resource: stored.resource,
    authTime: stored.authTime,
    familyId: stored.familyId,
  });

  if (!prepared.refreshTokenValues) {
    throw new OidcError(
      "server_error",
      "Refresh token scopes cannot produce a replacement",
      500
    );
  }

  const replacementTokenHash = prepared.refreshTokenValues.tokenHash;

  if (stored.usedAt) {
    return issueWithinReuseGrace(env, db, input.client, stored, prepared, now);
  }

  const [consumed] = await db.batch([
    db
      .update(oidcRefreshTokens)
      .set({
        usedAt: prepared.now,
        replacedByTokenHash: replacementTokenHash,
      })
      .where(
        and(
          eq(oidcRefreshTokens.tokenHash, tokenHash),
          isNull(oidcRefreshTokens.usedAt),
          isNull(oidcRefreshTokens.revokedAt),
          isNull(oidcRefreshTokens.replacedByTokenHash),
          gt(oidcRefreshTokens.expiresAt, prepared.now)
        )
      )
      .returning({ tokenHash: oidcRefreshTokens.tokenHash }),
    conditionalTokenInsert(db, {
      table: "access",
      values: prepared.accessTokenValues,
      from: "refresh_rotation",
      previousTokenHash: tokenHash,
      replacementTokenHash,
    }),
    conditionalTokenInsert(db, {
      table: "refresh",
      values: prepared.refreshTokenValues,
      from: "refresh_rotation",
      previousTokenHash: tokenHash,
      replacementTokenHash,
    }),
  ]);

  if (consumed.length === 0) {
    const [current] = await db
      .select()
      .from(oidcRefreshTokens)
      .where(eq(oidcRefreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!current || current.expiresAt <= new Date()) {
      throw new OidcError("invalid_grant", "Refresh token is expired");
    }

    // Another request rotated it a moment ago: the same client, racing itself.
    if (
      current.usedAt &&
      !current.revokedAt &&
      withinReuseGrace(current.usedAt, now)
    ) {
      return issueWithinReuseGrace(
        env,
        db,
        input.client,
        current,
        prepared,
        now
      );
    }

    await revokeTokenFamily(env, db, current.familyId);
    throw new OidcError("invalid_grant", "Refresh token was already used");
  }

  await recordTokenUsage(db, {
    clientId: input.client.id,
    userId: stored.userId,
    scopes: stored.scopes,
    now: prepared.now,
  });

  return prepared.response;
}

/**
 * The one check of an OAuth access token, wherever one is presented:
 * unexpired, of an active person, from an enabled client that person may
 * still use, and one `accepts` takes (the resource it is for, its scopes).
 * The token with its person and client, or null.
 */
export async function validAccessToken(
  db: Database,
  rawToken: string,
  accepts: (token: { resource: string | null; scopes: string[] }) => boolean
) {
  if (rawToken.length > 200) return null;
  const tokenHash = await hashToken(rawToken);

  const [token] = await db
    .select({
      clientId: oidcAccessTokens.clientId,
      familyId: oidcAccessTokens.familyId,
      scopes: oidcAccessTokens.scopes,
      resource: oidcAccessTokens.resource,
      expiresAt: oidcAccessTokens.expiresAt,
      user: {
        id: users.id,
        name: users.name,
        avatarId: users.avatarId,
        role: users.role,
        status: users.status,
        permissions: users.permissions,
      },
    })
    .from(oidcAccessTokens)
    .innerJoin(users, eq(oidcAccessTokens.userId, users.id))
    .where(
      and(
        eq(oidcAccessTokens.tokenHash, tokenHash),
        gt(oidcAccessTokens.expiresAt, new Date()),
        eq(users.status, "active")
      )
    )
    .limit(1);

  if (!token || !accepts(token)) return null;

  try {
    const client = await findEnabledClient(db, token.clientId);
    await assertUserCanUseClient(db, client, token.user.id);

    return { ...token, tokenHash, client };
  } catch {
    return null;
  }
}

/** Whether the access token with this hash is still unexpired and not revoked. */
export async function accessTokenLive(db: Database, tokenHash: string) {
  const [token] = await db
    .select({ tokenHash: oidcAccessTokens.tokenHash })
    .from(oidcAccessTokens)
    .where(
      and(
        eq(oidcAccessTokens.tokenHash, tokenHash),
        gt(oidcAccessTokens.expiresAt, new Date())
      )
    )
    .limit(1);

  return Boolean(token);
}

/** OIDC UserInfo: the claims an access token for the person's identity (`openid`) reads. */
export async function userInfoForAccessToken(
  db: Database,
  rawToken: string,
  /** The issuer's origin, where the `picture` is served. */
  origin: string
) {
  const token = await validAccessToken(db, rawToken, ({ scopes }) =>
    scopes.includes("openid")
  );

  if (!token) {
    throw new OidcError("invalid_token", "Access token is invalid", 401);
  }

  return {
    client: token.client,
    claims: {
      sub: token.user.id,
      ...(await identityClaims(db, {
        clientId: token.clientId,
        userId: token.user.id,
        scopes: token.scopes,
        origin,
      })),
    },
  };
}

export async function revokeToken(
  env: Env,
  db: Database,
  rawToken: string,
  clientId: string
) {
  const tokenHash = await hashToken(rawToken);

  const [refresh] = await db
    .select({
      familyId: oidcRefreshTokens.familyId,
      userId: oidcRefreshTokens.userId,
    })
    .from(oidcRefreshTokens)
    .where(
      and(
        eq(oidcRefreshTokens.tokenHash, tokenHash),
        eq(oidcRefreshTokens.clientId, clientId)
      )
    )
    .limit(1);

  if (refresh) {
    await revokeTokenFamily(env, db, refresh.familyId);
  } else {
    await db
      .delete(oidcAccessTokens)
      .where(
        and(
          eq(oidcAccessTokens.tokenHash, tokenHash),
          eq(oidcAccessTokens.clientId, clientId)
        )
      );
    // An event stream opened with it ends now.
    waitUntil(pokeEventAccess(env));
  }

  await insertOidcAudit(db, {
    eventType: "token.revoked",
    clientId,
  });
}

export async function cleanupExpiredOidcArtifacts(db: Database) {
  const now = new Date();

  const usedCodeRetentionCutoff = new Date(
    now.getTime() - REFRESH_TOKEN_TTL_MS
  );

  await db.batch([
    db
      .delete(oidcAuthorizationRequests)
      .where(lte(oidcAuthorizationRequests.expiresAt, now)),
    db
      .delete(oidcAuthorizationCodes)
      .where(
        or(
          and(
            isNull(oidcAuthorizationCodes.usedAt),
            lte(oidcAuthorizationCodes.expiresAt, now)
          ),
          and(
            isNotNull(oidcAuthorizationCodes.usedAt),
            lte(oidcAuthorizationCodes.usedAt, usedCodeRetentionCutoff)
          )
        )
      ),
    db.delete(oidcAccessTokens).where(lte(oidcAccessTokens.expiresAt, now)),
    db.delete(oidcRefreshTokens).where(lte(oidcRefreshTokens.expiresAt, now)),
    db
      .delete(oidcClientAssertions)
      .where(lte(oidcClientAssertions.expiresAt, now)),
    // Self-registered clients nobody authorized within a day are abandoned
    // registrations (or spam); everything they own cascades with them.
    db.delete(oidcClients).where(
      and(
        sql`${oidcClients.registration} <> 'admin'`,
        // One an administrator turned off stays, so it cannot come back.
        eq(oidcClients.enabled, true),
        lte(
          oidcClients.createdAt,
          new Date(now.getTime() - ABANDONED_CLIENT_TTL_MS)
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(oidcGrants)
            .where(eq(oidcGrants.clientId, oidcClients.id))
        )
      )
    ),
  ]);
}

type OidcAuditInput = {
  eventType: string;
  actorUserId?: string | null;
  subjectUserId?: string | null;
  clientId?: string | null;
  detail?: OidcAuditDetail;
};

export function insertOidcAudit(db: Database, input: OidcAuditInput) {
  return db.insert(oidcAuditEvents).values({
    id: createId("evt"),
    eventType: input.eventType,
    actorUserId: input.actorUserId ?? null,
    subjectUserId: input.subjectUserId ?? null,
    clientId: input.clientId ?? null,
    detail: input.detail,
  });
}
