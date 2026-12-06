import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context, ErrorHandler } from "hono";
import { z } from "zod";

import { identityScopes } from "../../shared/oidc";
import { isAllowedOidcClientRedirectUri } from "../../shared/sso-fields";
import { bearerToken, requireSessionAuth } from "../auth/middleware";
import { destroySession, readSessionFromContext } from "../auth/session";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { oidcClients } from "../db/schema";
import type { AppEnv } from "../env";
import { hashToken } from "../lib/crypto";
import { clientAddress, overRateLimit } from "../lib/rate-limit";
import type { RateLimitBinding } from "../lib/rate-limit";
import { zValidator } from "../lib/validator";
import {
  assertionIssuer,
  CLIENT_ASSERTION_TYPE,
  verifyClientAssertion,
  withSwitchedAuthentication,
} from "./client-assertion";
import {
  clientRules,
  parseResource,
  registersRedirect,
  resourceScopes,
} from "./client-rules";
import { consentView } from "./consent";
import { MAX_SCOPE_COUNT, OIDC_ISSUER_PATHS } from "./constants";
import { OidcError, oidcError } from "./errors";
import { claimsFromIdTokenHint, oidcIssuer, publicJwks } from "./keys";
import {
  assertSelfRegistrationAllowed,
  CLIENT_ASSERTION_ALGS,
  isMetadataDocumentClientId,
  moduleResourceMetadata,
  protectedResourceMetadata,
  registerDynamicClient,
  resolveClient,
} from "./mcp-clients";
import { aliasesWithin, workspaceScopeIds } from "./scopes";
import {
  assertUserCanUseClient,
  authenticatedAuthorizationRequest,
  authorizationErrorRedirect,
  createAuthorizationRequest,
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  findEnabledClient,
  finishAuthorizationRequest,
  getAuthorizationRequest,
  consentSkip,
  findGrant,
  grantableScopes,
  issueAuthorizationCode,
  resumeAuthorizationRequest,
  revokeToken,
  userInfoForAccessToken,
} from "./service";
import type { OidcClient } from "./service";
import {
  browserLoginTransaction,
  createLoginTransaction,
  setLoginTransactionCookie,
} from "./transaction";
import { webfinger } from "./webfinger";

function endpoint(issuer: string, path: string) {
  return new URL(path, issuer).toString();
}

function noStore(c: Context<AppEnv>) {
  c.header("cache-control", "no-store");
  c.header("pragma", "no-cache");
}

async function enforceRateLimit(
  c: Context<AppEnv>,
  input: {
    action: string;
    identifier: string;
    binding: RateLimitBinding;
    message: string;
  }
) {
  if (
    !(await overRateLimit(c, input.binding, input.action, input.identifier))
  ) {
    return;
  }

  throw new OidcError("temporarily_unavailable", input.message, 429);
}

/** The endpoints whose refusals any origin may read: token, revocation, userinfo. */
function answersAnyOrigin(path: string) {
  return ["/token", "/revoke", "/userinfo"].some((end) => path.endsWith(end));
}

/** The OAuth endpoints' `onError`: an OAuth error response (RFC 6749 section 5.2). */
const oauthErrorResponse: ErrorHandler<AppEnv> = (error, c) => {
  const normalized = oidcError(error);
  noStore(c);

  // RFC 6749 section 5.2: only a client that authenticated with HTTP Basic
  // is challenged; anywhere else a browser would ask for a password.
  if (
    normalized.code === "invalid_client" &&
    c.req.header("authorization")?.startsWith("Basic ")
  ) {
    c.header("www-authenticate", 'Basic realm="OIDC token endpoint"');
  }

  // A browser-based client reads why it was refused (an error holds nothing
  // a page could misuse), whichever origins an admin app's answers go to.
  if (c.req.header("origin") && answersAnyOrigin(c.req.path)) {
    c.header("access-control-allow-origin", "*");
  }

  return c.json(
    {
      error: normalized.code,
      error_description: normalized.message,
    },
    normalized.status
  );
};

/** The `onError` of the API the sign-in, consent and logout screens call. */
const oidcApiError: ErrorHandler<AppEnv> = (error, c) => {
  const normalized = oidcError(error);

  return c.json(
    {
      ok: false as const,
      error: { code: normalized.code, message: normalized.message },
    },
    normalized.status
  );
};

function validateRedirect(client: OidcClient, redirectUri: string | null) {
  if (!redirectUri || !registersRedirect(client.redirectUris, redirectUri)) {
    throw new OidcError(
      "invalid_request",
      "redirect_uri is not registered for this client"
    );
  }

  return redirectUri;
}

/**
 * RFC 9207: every authorization response, success or error, names its
 * issuer, so clients that talk to many servers can catch mix-up attacks.
 * Relative locations are this server's own login and consent pages.
 */
function withIssuer(c: Context<AppEnv>, location: string) {
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(location)) return location;
  let issuer: string;

  try {
    issuer = oidcIssuer(c.env);
  } catch {
    // Without a configured issuer there is nothing to name; never mask the
    // error response this redirect is carrying.
    return location;
  }

  const target = new URL(location);
  target.searchParams.set("iss", issuer);

  return target.toString();
}

/** Origins whose /mcp endpoint this server's tokens may be issued for. */
function resourceOrigins(c: Context<AppEnv>) {
  return [...new Set([oidcIssuer(c.env), new URL(c.req.url).origin])];
}

function parseAuthorizationParameters(
  url: URL,
  client: OidcClient,
  origins: readonly string[]
) {
  const redirectUri = validateRedirect(
    client,
    url.searchParams.get("redirect_uri")
  );

  const state = url.searchParams.get("state");

  // A registered address that the rules have since stopped allowing.
  if (!isAllowedOidcClientRedirectUri(redirectUri)) {
    throw new OidcError(
      "invalid_request",
      "redirect_uri must use HTTPS, HTTP on a loopback address, or the app's own scheme"
    );
  }

  if (url.searchParams.get("response_type") !== "code") {
    throw new OidcError(
      "unsupported_response_type",
      "Only response_type=code is supported"
    );
  }

  const requestedScopes = (url.searchParams.get("scope") ?? "")
    .split(/\s+/u)
    .filter(Boolean);

  if (requestedScopes.length > MAX_SCOPE_COUNT) {
    throw new OidcError("invalid_scope", "Too many scopes were requested");
  }

  const rules = clientRules(client);

  const asked = rules.requestedScopes(requestedScopes);

  const resource = rules.resource(
    asked,
    url.searchParams.get("resource"),
    origins
  );

  // Consent shows, and the token carries, only what the resource takes.
  const scopes = resourceScopes(asked, resource);

  const codeChallenge = url.searchParams.get("code_challenge");
  const challengeMethod = url.searchParams.get("code_challenge_method");

  if (
    codeChallenge === null &&
    challengeMethod === null &&
    !rules.pkceRequired
  ) {
    // Stored as "" so the token request knows no verifier may follow.
  } else if (
    !codeChallenge ||
    !/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge) ||
    challengeMethod !== "S256"
  ) {
    throw new OidcError(
      "invalid_request",
      "PKCE with code_challenge_method=S256 is required"
    );
  }

  const prompts = new Set(
    (url.searchParams.get("prompt") ?? "").split(/\s+/u).filter(Boolean)
  );

  if (
    [...prompts].some(
      (prompt) =>
        !["none", "login", "consent", "select_account"].includes(prompt)
    ) ||
    (prompts.has("none") && prompts.size > 1)
  ) {
    throw new OidcError("invalid_request", "Unsupported prompt value");
  }

  // A session holds one person, so there is no account to choose.
  prompts.delete("select_account");

  const maxAgeRaw = url.searchParams.get("max_age");

  if (maxAgeRaw !== null && !/^\d+$/u.test(maxAgeRaw)) {
    throw new OidcError(
      "invalid_request",
      "max_age must be a non-negative integer"
    );
  }

  const maxAge = maxAgeRaw === null ? undefined : Number(maxAgeRaw);

  if (maxAge !== undefined && (!Number.isSafeInteger(maxAge) || maxAge < 0)) {
    throw new OidcError(
      "invalid_request",
      "max_age must be a non-negative integer"
    );
  }

  return {
    redirectUri,
    state,
    scopes,
    resource,
    codeChallenge: codeChallenge ?? "",
    nonce: url.searchParams.get("nonce"),
    prompts,
    maxAge,
  };
}

/** A form field as text; one that is missing or a file reads as undefined. */
const formText = z.string().optional().catch(undefined);

/** The form fields the token and revocation endpoints read (RFC 6749, RFC 7009). */
const oauthFormSchema = z.object({
  client_id: formText,
  client_secret: formText,
  client_assertion_type: formText,
  client_assertion: formText,
  grant_type: formText,
  code: formText,
  redirect_uri: formText,
  code_verifier: formText,
  refresh_token: formText,
  resource: formText,
  token: formText,
});

type OAuthForm = z.infer<typeof oauthFormSchema>;

/**
 * The client a token or revocation request comes from, authenticated as it
 * registered: a secret (HTTP Basic or in the form), a signed assertion
 * (`private_key_jwt`, for metadata-document clients whose document says
 * so; `audiences` are what it may be addressed to), or nothing for a
 * public client.
 */
async function authenticateClient(
  db: Database,
  request: Request,
  body: Pick<
    OAuthForm,
    "client_id" | "client_secret" | "client_assertion_type" | "client_assertion"
  >,
  audiences: string[]
) {
  const assertion =
    body.client_assertion_type === undefined &&
    body.client_assertion === undefined
      ? null
      : body.client_assertion_type === CLIENT_ASSERTION_TYPE &&
          body.client_assertion
        ? body.client_assertion
        : failedClientAuthentication();

  // RFC 7523 section 3: the assertion names its client when the form does not.
  let clientId =
    body.client_id ??
    (assertion ? assertionIssuer(assertion) : null) ??
    undefined;

  // client_secret_post sends the secret in the form body.
  let secret = body.client_secret;

  const authorization = request.headers.get("authorization");

  if (authorization?.startsWith("Basic ")) {
    if (secret !== undefined) {
      throw new OidcError(
        "invalid_request",
        "Use one client authentication method, not both",
        400
      );
    }

    try {
      const decoded = atob(authorization.slice(6));
      const separator = decoded.indexOf(":");

      if (separator === -1) throw new Error("separator");
      clientId = decodeURIComponent(decoded.slice(0, separator));
      secret = decodeURIComponent(decoded.slice(separator + 1));
    } catch {
      throw new OidcError(
        "invalid_client",
        "Client authentication is invalid",
        401
      );
    }
  }

  if (!clientId) {
    throw new OidcError("invalid_client", "client_id is required", 401);
  }

  let client: OidcClient;

  try {
    // A metadata document is fetched (and its client stored) only while
    // apps may register themselves, as /authorize does; one stored already
    // keeps refreshing and revoking its tokens, as registered apps do.
    const stored = await findEnabledClient(db, clientId).catch(() => null);

    if (!stored && isMetadataDocumentClientId(clientId)) {
      await assertSelfRegistrationAllowed(db);
    }

    client = stored ?? (await resolveClient(db, clientId));
  } catch {
    throw new OidcError("invalid_client", "Client authentication failed", 401);
  }

  client = await withSwitchedAuthentication(db, client, Boolean(assertion));

  if (client.assertionKeys) {
    if (!assertion || secret !== undefined || authorization) {
      failedClientAuthentication();
    }

    await verifyClientAssertion(
      db,
      { ...client, assertionKeys: client.assertionKeys },
      assertion,
      audiences
    );

    return client;
  }

  if (assertion) failedClientAuthentication();

  if (client.clientType === "confidential") {
    if (!secret || !client.secretHash) {
      throw new OidcError(
        "invalid_client",
        "Client authentication failed",
        401
      );
    }

    const providedHash = await hashToken(secret);

    if (!constantTimeEqual(providedHash, client.secretHash)) {
      throw new OidcError(
        "invalid_client",
        "Client authentication failed",
        401
      );
    }
  } else if (secret || authorization) {
    throw new OidcError(
      "invalid_client",
      "Public clients must not use a client secret",
      401
    );
  }

  return client;
}

function failedClientAuthentication(): never {
  throw new OidcError("invalid_client", "Client authentication failed", 401);
}

/** What a client may address its assertion to: this endpoint, the token endpoint or the issuer. */
function assertionAudiences(c: Context<AppEnv>) {
  const issuer = oidcIssuer(c.env);
  const here = new URL(c.req.url);

  return [
    endpoint(issuer, OIDC_ISSUER_PATHS.token),
    issuer,
    `${here.origin}${here.pathname}`,
  ];
}

function constantTimeEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let difference = 0;

  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }

  return difference === 0;
}

/**
 * CORS for a token, revocation or userinfo answer. An app an administrator
 * added is answered at the origins they listed; a self-registered one (an
 * MCP client, possibly in a browser, like MCP Inspector) anywhere, since it
 * is public and holds no secret a page could misuse: its code is useless
 * without its PKCE verifier.
 */
function allowClientOrigin(c: Context<AppEnv>, client: OidcClient) {
  const origin = c.req.header("origin");

  if (!origin) return;

  if (clientRules(client).selfRegistered) {
    c.header("access-control-allow-origin", "*");

    return;
  }

  if (!client.allowedOrigins.includes(origin)) return;
  c.header("access-control-allow-origin", origin);
  c.header("vary", "Origin");
}

/** A CORS preflight answer for `methods`, with the headers OAuth and MCP clients send. */
function corsPreflight(c: Context<AppEnv>, origin: string, methods: string) {
  c.header("access-control-allow-origin", origin);
  c.header("access-control-allow-methods", methods);
  c.header(
    "access-control-allow-headers",
    "authorization, content-type, mcp-protocol-version"
  );
  c.header("access-control-max-age", "600");

  if (origin !== "*") c.header("vary", "Origin");

  return c.body(null, 204);
}

/** One metadata document for both OpenID Connect Discovery and RFC 8414. */
function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.authorization),
    token_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.token),
    userinfo_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.userinfo),
    revocation_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.revocation),
    registration_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.registration),
    end_session_endpoint: endpoint(issuer, OIDC_ISSUER_PATHS.logout),
    jwks_uri: endpoint(issuer, OIDC_ISSUER_PATHS.jwks),
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["RS256"],
    scopes_supported: [
      ...identityScopes,
      ...workspaceScopeIds(),
      ...aliasesWithin(workspaceScopeIds()),
    ],
    claims_supported: [
      "sub",
      "iss",
      "aud",
      "exp",
      "iat",
      "auth_time",
      "nonce",
      "amr",
      "name",
      "given_name",
      "family_name",
      "preferred_username",
      "picture",
      "email",
      "email_verified",
      "groups",
    ],
    backchannel_logout_supported: true,
    backchannel_logout_session_supported: false,
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: [
      "client_secret_basic",
      "client_secret_post",
      "private_key_jwt",
      "none",
    ],
    token_endpoint_auth_signing_alg_values_supported: [
      ...CLIENT_ASSERTION_ALGS,
    ],
    code_challenge_methods_supported: ["S256"],
    // MCP clients identify themselves with a metadata document URL, or register.
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export const wellKnownRoutes = new Hono<AppEnv>()
  .on("GET", ["/openid-configuration", "/oauth-authorization-server"], (c) => {
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=300");

    return c.json(authorizationServerMetadata(oidcIssuer(c.env)));
  })
  // On the workspace's domains too, where alchemy.run.ts turns it on.
  .get("/webfinger", webfinger)
  // Browser-based MCP clients (MCP Inspector) read all of these cross-origin.
  .options("/*", (c) => corsPreflight(c, "*", "GET, OPTIONS"))
  .get("/oauth-protected-resource/mcp", (c) => {
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=300");

    return c.json(protectedResourceMetadata(c.env, new URL(c.req.url).origin));
  })
  .get("/oauth-protected-resource", (c) => {
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=300");

    return c.json(protectedResourceMetadata(c.env, new URL(c.req.url).origin));
  })
  // RFC 9728 §3.1: a module's resource at /x has its metadata at …/x.
  .get("/oauth-protected-resource/*", (c) => {
    const metadata = moduleResourceMetadata(
      c.env,
      new URL(c.req.url).origin,
      c.req.path.slice("/.well-known/oauth-protected-resource".length)
    );

    if (!metadata) return c.notFound();
    c.header("access-control-allow-origin", "*");
    c.header("cache-control", "public, max-age=300");

    return c.json(metadata);
  })
  .get("/jwks.json", async (c) => {
    c.header("access-control-allow-origin", "*");
    c.header(
      "cache-control",
      "public, max-age=300, stale-while-revalidate=300"
    );

    return c.json(await publicJwks(c.env));
  })
  .onError(oauthErrorResponse);

export const oidcRoutes = new Hono<AppEnv>()
  .get("/authorize/resume/:id", async (c) => {
    noStore(c);
    let redirectUri: string | undefined;
    let state: string | null | undefined;

    try {
      const session = await readSessionFromContext(c);

      if (!session) {
        throw new OidcError(
          "login_required",
          "The authenticated browser session is unavailable"
        );
      }

      const db = createDb(c.env.DB);

      const request = await authenticatedAuthorizationRequest(
        db,
        c.req.param("id"),
        session.user.id
      );

      state = request.state;

      // Errors go to the app only as on /authorize: while it is on and still
      // registers the address, and a self-registered one only for someone
      // who let it in.
      const client = await findEnabledClient(db, request.clientId);

      if (
        registersRedirect(client.redirectUris, request.redirectUri) &&
        (!clientRules(client).selfRegistered ||
          (await findGrant(db, client.id, session.user.id)))
      ) {
        redirectUri = request.redirectUri;
      }

      if (session.authTime.getTime() < request.authTime.getTime()) {
        throw new OidcError(
          "login_required",
          "The browser session predates the re-authentication transaction"
        );
      }

      return c.redirect(
        withIssuer(c, await resumeAuthorizationRequest(db, request))
      );
    } catch (error) {
      if (!redirectUri) throw error;
      const normalized = oidcError(error);

      return c.redirect(
        withIssuer(
          c,
          authorizationErrorRedirect(
            redirectUri,
            normalized.code,
            state,
            normalized.message
          )
        )
      );
    }
  })
  .get("/authorize", async (c) => {
    noStore(c);
    const url = new URL(c.req.url);
    const state = url.searchParams.get("state");
    let redirectUri: string | undefined;

    try {
      await enforceRateLimit(c, {
        action: "oidc-authorize",
        identifier: clientAddress(c.req.raw),
        binding: "RATE_LIMIT_60",
        message: "Too many authorization requests",
      });
      const clientId = url.searchParams.get("client_id");

      if (!clientId) {
        throw new OidcError("invalid_request", "client_id is required");
      }

      const db = createDb(c.env.DB);

      // Before a metadata document is fetched and its client stored.
      if (isMetadataDocumentClientId(clientId)) {
        await assertSelfRegistrationAllowed(db);
      }

      const client = await resolveClient(db, clientId);

      if (clientRules(client).selfRegistered) {
        await assertSelfRegistrationAllowed(db);
      }

      const validRedirect = validateRedirect(
        client,
        url.searchParams.get("redirect_uri")
      );

      // Anyone can register an app with any redirect: its errors go there
      // only for someone who already let it in, or a link from it would
      // send whoever opens it anywhere (an open redirect).
      const session = await readSessionFromContext(c);

      if (
        !clientRules(client).selfRegistered ||
        (session && (await findGrant(db, client.id, session.user.id)))
      ) {
        redirectUri = validRedirect;
      }

      const parameters = parseAuthorizationParameters(
        url,
        client,
        resourceOrigins(c)
      );

      const needsReauthentication =
        parameters.prompts.has("login") ||
        (parameters.maxAge !== undefined &&
          session !== null &&
          (parameters.maxAge === 0 ||
            Date.now() - session.authTime.getTime() >
              parameters.maxAge * 1000));

      if (!session || needsReauthentication) {
        // Answered at the app's address only where errors may go there
        // (redirectUri, gated above): a self-registered app's, with no
        // session, would make this an open redirect.
        if (parameters.prompts.has("none")) {
          throw new OidcError("login_required", "No one is signed in");
        }

        const transaction = await createLoginTransaction(db, {
          clientId: client.id,
          redirectUri: parameters.redirectUri,
          scopes: parameters.scopes,
          resource: parameters.resource,
          state: parameters.state,
          nonce: parameters.nonce,
          codeChallenge: parameters.codeChallenge,
          forceConsent: parameters.prompts.has("consent"),
        });

        setLoginTransactionCookie(c, transaction);

        return c.redirect(`/oidc/login/${encodeURIComponent(transaction.id)}`);
      }

      await assertUserCanUseClient(db, client, session.user.id);

      const grantable = await grantableScopes(
        db,
        session.user.id,
        parameters.scopes
      );

      const skipped = consentSkip(client, {
        requested: parameters.scopes,
        grantable,
        grant: await findGrant(db, client.id, session.user.id),
      });

      // Thrown, so it reaches the app only where errors may (redirectUri).
      if (parameters.prompts.has("none") && !skipped) {
        throw new OidcError("consent_required", "Consent is required");
      }

      if (!parameters.prompts.has("consent") && skipped) {
        return c.redirect(
          withIssuer(
            c,
            await issueAuthorizationCode(db, {
              clientId: client.id,
              userId: session.user.id,
              redirectUri: parameters.redirectUri,
              scopes: skipped,
              resource: parameters.resource,
              state: parameters.state,
              nonce: parameters.nonce,
              codeChallenge: parameters.codeChallenge,
              authTime: session.authTime,
            })
          )
        );
      }

      const requestId = await createAuthorizationRequest(db, {
        clientId: client.id,
        userId: session.user.id,
        redirectUri: parameters.redirectUri,
        scopes: parameters.scopes,
        resource: parameters.resource,
        state: parameters.state,
        nonce: parameters.nonce,
        codeChallenge: parameters.codeChallenge,
        authTime: session.authTime,
      });

      return c.redirect(`/oidc/consent/${requestId}`);
    } catch (error) {
      if (!redirectUri) throw error;
      const normalized = oidcError(error);

      return c.redirect(
        withIssuer(
          c,
          authorizationErrorRedirect(
            redirectUri,
            normalized.code,
            state,
            normalized.message
          )
        )
      );
    }
  })
  // Before the request names its client, the preflight cannot know it: an
  // origin an administrator's app lists is answered as itself, any other
  // as "*", which only self-registered (public) clients' answers carry.
  .on("OPTIONS", ["/token", "/userinfo", "/revoke"], async (c) => {
    const origin = c.req.header("origin");

    if (origin) {
      const [allowed] = await createDb(c.env.DB)
        .select({ id: oidcClients.id })
        .from(oidcClients)
        .where(
          and(
            eq(oidcClients.enabled, true),
            sql`EXISTS (
              SELECT 1 FROM json_each(${oidcClients.allowedOrigins})
              WHERE json_each.value = ${origin}
            )`
          )
        )
        .limit(1);

      return corsPreflight(c, allowed ? origin : "*", "GET, POST, OPTIONS");
    }

    return c.body(null, 204);
  })
  .options("/register", (c) => corsPreflight(c, "*", "POST, OPTIONS"))
  .post("/token", async (c) => {
    await enforceRateLimit(c, {
      action: "oidc-token-ip",
      identifier: clientAddress(c.req.raw),
      binding: "RATE_LIMIT_60",
      message: "Too many token requests",
    });

    const body = oauthFormSchema.parse(await c.req.parseBody());
    const db = createDb(c.env.DB);

    const client = await authenticateClient(
      db,
      c.req.raw,
      body,
      assertionAudiences(c)
    );

    allowClientOrigin(c, client);
    await enforceRateLimit(c, {
      action: "oidc-token-client",
      identifier: `${clientAddress(c.req.raw)}:${client.id}`,
      binding: "RATE_LIMIT_120",
      message: "Too many token requests",
    });

    const resource =
      body.resource === undefined
        ? null
        : parseResource(body.resource, resourceOrigins(c));

    const grantType = body.grant_type ?? "";

    if (grantType === "authorization_code") {
      const code = body.code ?? "";

      const redirectUri = body.redirect_uri ?? "";

      const codeVerifier = body.code_verifier ?? "";

      if (
        !code ||
        !redirectUri ||
        (codeVerifier && !/^[A-Za-z0-9\-._~]{43,128}$/u.test(codeVerifier))
      ) {
        throw new OidcError(
          "invalid_request",
          "code, redirect_uri and a valid code_verifier are required"
        );
      }

      noStore(c);

      return c.json(
        await exchangeAuthorizationCode(db, c.env, {
          code,
          client,
          redirectUri,
          codeVerifier,
          resource,
        })
      );
    }

    if (grantType === "refresh_token") {
      const refreshToken = body.refresh_token ?? "";

      if (!refreshToken) {
        throw new OidcError("invalid_request", "refresh_token is required");
      }

      noStore(c);

      return c.json(
        await exchangeRefreshToken(db, c.env, {
          refreshToken,
          client,
          resource,
        })
      );
    }

    throw new OidcError(
      "unsupported_grant_type",
      "Only authorization_code and refresh_token are supported"
    );
  })
  // RFC 6750: a refused userinfo request names the scheme it expects.
  .use("/userinfo", async (c, next) => {
    await next();

    if (c.error) c.header("www-authenticate", 'Bearer realm="OIDC userinfo"');
  })
  .on(["GET", "POST"], "/userinfo", async (c) => {
    const token = bearerToken(c.req.raw);

    if (!token) {
      throw new OidcError(
        "invalid_token",
        "Bearer access token is required",
        401
      );
    }

    noStore(c);

    const userinfo = await userInfoForAccessToken(
      createDb(c.env.DB),
      token,
      oidcIssuer(c.env)
    );

    allowClientOrigin(c, userinfo.client);

    return c.json(userinfo.claims);
  })
  .post("/register", async (c) => {
    // Any page may register a public client, and read why it was refused.
    c.header("access-control-allow-origin", "*");
    await enforceRateLimit(c, {
      action: "oauth-register",
      identifier: clientAddress(c.req.raw),
      binding: "RATE_LIMIT_20",
      message: "Too many client registrations",
    });
    const body = await c.req.text();
    noStore(c);

    return c.json(await registerDynamicClient(createDb(c.env.DB), body), 201);
  })
  .post("/revoke", async (c) => {
    await enforceRateLimit(c, {
      action: "oidc-revoke-ip",
      identifier: clientAddress(c.req.raw),
      binding: "RATE_LIMIT_60",
      message: "Too many revocation requests",
    });

    const body = oauthFormSchema.parse(await c.req.parseBody());
    const db = createDb(c.env.DB);

    const client = await authenticateClient(
      db,
      c.req.raw,
      body,
      assertionAudiences(c)
    );

    allowClientOrigin(c, client);
    await enforceRateLimit(c, {
      action: "oidc-revoke-client",
      identifier: `${clientAddress(c.req.raw)}:${client.id}`,
      binding: "RATE_LIMIT_120",
      message: "Too many revocation requests",
    });
    const token = body.token ?? "";

    if (token) {
      await revokeToken(c.env, db, token, client.id);
    }

    noStore(c);

    return c.body(null, 200);
  })
  .get("/logout", async (c) => {
    noStore(c);
    const db = createDb(c.env.DB);
    const session = await readSessionFromContext(c);

    const query = {
      clientId: c.req.query("client_id") ?? undefined,
      idTokenHint: c.req.query("id_token_hint") ?? undefined,
      postLogoutRedirectUri:
        c.req.query("post_logout_redirect_uri") ?? undefined,
      state: c.req.query("state") ?? undefined,
    };

    const resolved = await resolveLogoutRequest(
      c.env,
      db,
      session?.user.id ?? null,
      query
    );

    if (resolved.kind === "error") throw resolved.error;

    if (resolved.kind === "confirm") {
      const confirm = new URL("/oidc/logout", oidcIssuer(c.env));

      for (const [key, value] of Object.entries({
        client_id: query.clientId,
        id_token_hint: query.idTokenHint,
        post_logout_redirect_uri: query.postLogoutRedirectUri,
        state: query.state,
      })) {
        if (value) confirm.searchParams.set(key, value);
      }

      return c.redirect(confirm.toString());
    }

    if (resolved.destroySession && session) {
      await destroySession(db, c, {
        sessionId: session.id,
        userId: session.user.id,
      });
    }

    return c.redirect(resolved.redirectTo);
  })
  .onError(oauthErrorResponse);

export const oidcLogoutRoutes = new Hono<AppEnv>()
  .use("*", requireSessionAuth)
  .post(
    "/",
    zValidator(
      "json",
      z.object({
        client_id: z.string().optional(),
        id_token_hint: z.string().optional(),
        post_logout_redirect_uri: z.string().optional(),
        state: z.string().optional(),
      })
    ),
    async (c) => {
      const body = c.req.valid("json");
      const db = createDb(c.env.DB);
      const userId = c.get("user").id;

      const resolved = await resolveLogoutRequest(
        c.env,
        db,
        userId,
        {
          clientId: body.client_id,
          idTokenHint: body.id_token_hint,
          postLogoutRedirectUri: body.post_logout_redirect_uri,
          state: body.state,
        },
        { confirmed: true }
      );

      if (resolved.kind === "error") throw resolved.error;

      if (resolved.kind !== "complete") {
        throw new OidcError(
          "server_error",
          "Logout confirmation could not be completed",
          500
        );
      }

      await destroySession(db, c, {
        sessionId: c.get("sessionId"),
        userId,
      });

      return c.json({
        ok: true as const,
        redirectTo: resolved.redirectTo,
      });
    }
  )
  .onError(oidcApiError);

/** Where a logout request goes next: done, the confirm screen, or refused. */
type LogoutResolution =
  | { kind: "complete"; redirectTo: string; destroySession: boolean }
  | { kind: "confirm" }
  | { kind: "error"; error: OidcError };

async function resolveLogoutRequest(
  env: AppEnv["Bindings"],
  db: Database,
  userId: string | null,
  query: {
    clientId?: string;
    idTokenHint?: string;
    postLogoutRedirectUri?: string;
    state?: string;
  },
  options: { confirmed?: boolean } = {}
) {
  let { clientId } = query;

  if (query.idTokenHint) {
    let hint: Awaited<ReturnType<typeof claimsFromIdTokenHint>> | undefined;

    try {
      hint = await claimsFromIdTokenHint(env, query.idTokenHint);
    } catch {
      hint = undefined;
    }

    if (hint) {
      if (clientId && clientId !== hint.clientId) {
        return {
          kind: "error",
          error: new OidcError(
            "invalid_request",
            "client_id does not match id_token_hint"
          ),
        } satisfies LogoutResolution;
      }

      if (userId && userId !== hint.subject) {
        return {
          kind: "error",
          error: new OidcError(
            "invalid_request",
            "id_token_hint does not belong to the current session"
          ),
        } satisfies LogoutResolution;
      }

      clientId = hint.clientId;
    }
  }

  const home = new URL("/", oidcIssuer(env)).toString();
  let redirectTo = home;

  if (query.postLogoutRedirectUri && clientId) {
    try {
      const client = await findEnabledClient(db, clientId);

      if (client.postLogoutRedirectUris.includes(query.postLogoutRedirectUri)) {
        const target = new URL(query.postLogoutRedirectUri);

        if (query.state) target.searchParams.set("state", query.state);
        redirectTo = target.toString();
      }
    } catch {
      // Keep the OP home redirect when the registered logout URI is unavailable.
    }
  }

  if (!userId) {
    return {
      kind: "complete",
      redirectTo,
      destroySession: false,
    } satisfies LogoutResolution;
  }

  if (options.confirmed) {
    return {
      kind: "complete",
      redirectTo,
      destroySession: true,
    } satisfies LogoutResolution;
  }

  return { kind: "confirm" } satisfies LogoutResolution;
}

export const oidcConsentRoutes = new Hono<AppEnv>()
  .use("*", requireSessionAuth)
  .get("/:id", async (c) => {
    const db = createDb(c.env.DB);
    const user = c.get("user");

    const request = await getAuthorizationRequest(
      db,
      c.req.param("id"),
      user.id
    );

    return c.json({
      ok: true as const,
      request: consentView(
        request,
        user,
        await findGrant(db, request.clientId, user.id)
      ),
    });
  })
  .post(
    "/:id",
    zValidator(
      "json",
      z.discriminatedUnion("approved", [
        z.object({ approved: z.literal(false) }),
        z.object({
          approved: z.literal(true),
          /** The scopes the person allowed, of those asked for. */
          scopes: z.array(z.string().max(100)).max(MAX_SCOPE_COUNT),
        }),
      ])
    ),
    async (c) => {
      const body = c.req.valid("json");

      const redirectTo = withIssuer(
        c,
        await finishAuthorizationRequest(c.env, createDb(c.env.DB), {
          requestId: c.req.param("id"),
          userId: c.get("user").id,
          allowed: body.approved ? body.scopes : null,
        })
      );

      return c.json({ ok: true as const, redirectTo });
    }
  )
  .onError(oidcApiError);

export const oidcLoginRoutes = new Hono<AppEnv>()
  .get("/:id", async (c) => {
    const transaction = await browserLoginTransaction(
      createDb(c.env.DB),
      c,
      c.req.param("id")
    );

    return c.json({
      ok: true as const,
      transaction: {
        id: transaction.id,
        clientName: transaction.clientName,
        expiresAt: transaction.expiresAt,
      },
    });
  })
  .onError(oidcApiError);
