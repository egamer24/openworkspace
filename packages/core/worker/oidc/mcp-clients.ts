import { and, asc, eq, max } from "drizzle-orm";
import { z } from "zod";

import { isAllowedOidcClientRedirectUri } from "../../shared/sso-fields";
import type { Database } from "../db/client";
import type { ClientAssertionKeys } from "../db/json";
import {
  oidcAccessTokens,
  oidcClients,
  oidcRefreshTokens,
  settings,
  users,
} from "../db/schema";
import type { AppEnv, SessionUser } from "../env";
import { createId } from "../lib/ids";
import { jsonObjectSchema } from "../lib/json";
import type { JsonObject } from "../lib/json";
import { readBounded } from "../lib/stream";
import { protectedResourceAt } from "../modules";
import { mcpResourceUri, selfRegisteredScopes } from "./client-rules";
import { OidcError } from "./errors";
import { oidcIssuer } from "./keys";
import {
  aliasesWithin,
  coveredScopes,
  defaultSelfRegisteredScopes,
  workspaceScopeIds,
} from "./scopes";
import { findEnabledClient, validAccessToken } from "./service";

export const METADATA_DOCUMENT_TTL_MS = 24 * 60 * 60 * 1000;

/** A cached document still serves while its host is briefly unreachable. */
const METADATA_DOCUMENT_STALE_MS = 7 * 24 * 60 * 60 * 1000;
const METADATA_DOCUMENT_MAX_BYTES = 16 * 1024;
const METADATA_FETCH_TIMEOUT_MS = 5000;
const MAX_CLIENT_NAME = 100;
const MAX_REDIRECT_URIS = 10;

/** Where a self-registered client comes from: its metadata document's host, else where it redirects. */
export function clientHost(client: {
  id: string;
  registration: string;
  redirectUris: string[];
}) {
  const address =
    client.registration === "metadata_document"
      ? client.id
      : client.redirectUris[0];

  if (!address) return null;

  try {
    // An app scheme's redirect (com.example.app:/cb) has no host.
    return new URL(address).host || null;
  } catch {
    return null;
  }
}

/**
 * When each person last used each app: the newest refresh or access token
 * issued to them for it. Only `userId`'s apps, when given.
 */
export async function lastAppUse(db: Database, userId?: string) {
  const [refreshUse, accessUse] = await Promise.all([
    db
      .select({
        clientId: oidcRefreshTokens.clientId,
        userId: oidcRefreshTokens.userId,
        at: max(oidcRefreshTokens.createdAt),
      })
      .from(oidcRefreshTokens)
      .where(userId ? eq(oidcRefreshTokens.userId, userId) : undefined)
      .groupBy(oidcRefreshTokens.clientId, oidcRefreshTokens.userId),
    db
      .select({
        clientId: oidcAccessTokens.clientId,
        userId: oidcAccessTokens.userId,
        at: max(oidcAccessTokens.createdAt),
      })
      .from(oidcAccessTokens)
      .where(userId ? eq(oidcAccessTokens.userId, userId) : undefined)
      .groupBy(oidcAccessTokens.clientId, oidcAccessTokens.userId),
  ]);

  const lastUse = new Map<string, Date>();

  for (const row of [...refreshUse, ...accessUse]) {
    if (!row.at) continue;
    const key = `${row.clientId}\0${row.userId}`;
    const at = new Date(row.at);
    const previous = lastUse.get(key);

    if (previous === undefined || previous < at) lastUse.set(key, at);
  }

  return (clientId: string, user: string) =>
    lastUse.get(`${clientId}\0${user}`) ?? null;
}

/** RFC 9728 metadata location for a module's protected resource at `path`. */
export function moduleResourceMetadataUrl(origin: string, path: string) {
  return `${origin}/.well-known/oauth-protected-resource${path}`;
}

/**
 * OAuth 2.0 Protected Resource Metadata for the module's resource at
 * `path`; undefined when no module serves one there.
 */
export function moduleResourceMetadata(
  env: AppEnv["Bindings"],
  origin: string,
  path: string
) {
  const resource = protectedResourceAt(path);

  if (!resource) return undefined;

  return {
    resource: `${origin}${resource.path}`,
    authorization_servers: [oidcIssuer(env)],
    scopes_supported: [
      ...resource.scopes,
      ...aliasesWithin(resource.scopes),
      "offline_access",
    ],
    bearer_methods_supported: ["header"],
    resource_name: resource.name,
  };
}

/** RFC 9728 metadata location for the MCP endpoint served at `origin`. */
export function protectedResourceMetadataUrl(origin: string) {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

/**
 * OAuth 2.0 Protected Resource Metadata for the MCP endpoint: clients learn
 * the authorization server and the scopes there are from here.
 */
export function protectedResourceMetadata(
  env: AppEnv["Bindings"],
  origin: string
) {
  return {
    resource: mcpResourceUri(origin),
    authorization_servers: [oidcIssuer(env)],
    scopes_supported: [
      ...workspaceScopeIds(),
      ...aliasesWithin(workspaceScopeIds()),
      "offline_access",
    ],
    bearer_methods_supported: ["header"],
    resource_name: "OpenWorkspace",
  };
}

/** The settings row for "Allow apps to register themselves"; on unless an administrator turned it off. */
const SELF_REGISTRATION_KEY = "allow_client_registration";

export async function selfRegistrationAllowed(db: Database) {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, SELF_REGISTRATION_KEY))
    .limit(1);

  return row?.value !== "false";
}

export async function setSelfRegistrationAllowed(
  db: Database,
  allowed: boolean
) {
  const now = new Date();
  await db
    .insert(settings)
    .values({
      key: SELF_REGISTRATION_KEY,
      value: String(allowed),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: String(allowed), updatedAt: now },
    });
}

/**
 * With self-registration off, apps that register themselves (RFC 7591) or
 * name a metadata document are refused at registration and authorization.
 * Tokens they already hold keep working until revoked.
 */
export async function assertSelfRegistrationAllowed(db: Database) {
  if (!(await selfRegistrationAllowed(db))) {
    throw new OidcError(
      "access_denied",
      "This workspace does not accept apps that register themselves",
      403
    );
  }
}

/** Self-registered clients are attributed to the workspace's first administrator. */
async function registrationOwner(db: Database) {
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.status, "active")))
    .orderBy(asc(users.createdAt))
    .limit(1);

  if (!owner) {
    throw new OidcError(
      "temporarily_unavailable",
      "The workspace has no administrator yet",
      503
    );
  }

  return owner.id;
}

const redirectUrisSchema = z
  .array(
    z
      .string()
      .max(2048)
      .refine(
        isAllowedOidcClientRedirectUri,
        "redirect_uris must use HTTPS, HTTP on a loopback address, or the app's own scheme"
      )
  )
  .nonempty()
  .max(MAX_REDIRECT_URIS);

const clientNameSchema = z.string().trim().min(1).max(MAX_CLIENT_NAME);

/** The grant types a self-registered client can use here. */
const SUPPORTED_GRANT_TYPES = ["authorization_code", "refresh_token"];

/**
 * An RFC 7591 registration, read leniently: a client describes itself in
 * its own terms, and the server answers with what it actually registered
 * (section 3.2.1). Grant types, scopes and an authentication method it
 * cannot use here are replaced, not refused.
 */
const registrationSchema = z.object({
  redirect_uris: redirectUrisSchema,
  client_name: clientNameSchema.optional(),
  grant_types: z
    .array(z.string().max(200))
    .max(20)
    .default(SUPPORTED_GRANT_TYPES)
    .transform((types) =>
      SUPPORTED_GRANT_TYPES.filter((type) => types.includes(type))
    )
    .refine(
      (types) => types.includes("authorization_code"),
      "grant_types must include authorization_code"
    ),
  response_types: z
    .array(z.string().max(200))
    .max(20)
    .default(["code"])
    .refine(
      (types) => types.includes("code"),
      "response_types must include code"
    )
    .transform(() => ["code"]),
  scope: z.string().max(2000).optional(),
});

function clientMetadataError(error: z.ZodError) {
  const issue = error.issues[0];
  const field = issue?.path.join(".") || "metadata";

  return new OidcError(
    "invalid_client_metadata",
    `${field}: ${issue?.message ?? "invalid"}`
  );
}

/** RFC 7591 dynamic registration, for MCP clients that do not publish a metadata document. */
export async function registerDynamicClient(db: Database, body: string) {
  let json: unknown;

  try {
    json = JSON.parse(body);
  } catch {
    throw new OidcError(
      "invalid_client_metadata",
      "The registration body must be JSON"
    );
  }

  await assertSelfRegistrationAllowed(db);
  const parsed = registrationSchema.safeParse(json);

  if (!parsed.success) throw clientMetadataError(parsed.error);
  const input = parsed.data;
  let scopes: string[];

  try {
    scopes = selfRegisteredScopes(
      (input.scope ?? "").split(/\s+/u).filter(Boolean)
    );
  } catch {
    // None it could use (Claude registers `claudeai`): what it gets by
    // default, as if it named none. Each authorization asks for its own.
    scopes = defaultSelfRegisteredScopes();
  }

  const id = createId("mcpc");
  const now = new Date();

  const redirect = new URL(input.redirect_uris[0]);

  // An app's own scheme (com.example.app:/cb) may have no host.
  const name =
    input.client_name ?? (redirect.hostname || redirect.protocol.slice(0, -1));

  await db.insert(oidcClients).values({
    id,
    name,
    clientType: "public",
    redirectUris: input.redirect_uris,
    // What it registered for; each authorization still asks for its own.
    allowedScopes: scopes,
    trusted: false,
    enabled: true,
    registration: "dynamic",
    createdByUserId: await registrationOwner(db),
    createdAt: now,
    updatedAt: now,
  });

  return {
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: input.redirect_uris,
    // What its tokens can actually do, whatever subset it named.
    grant_types: [...SUPPORTED_GRANT_TYPES],
    response_types: input.response_types,
    token_endpoint_auth_method: "none" as const,
    scope: scopes.join(" "),
  };
}

/**
 * Client ID Metadata Documents: an HTTPS URL with a path is itself the
 * client ID, and the JSON it serves describes the client. Only on the
 * default port of a named host: an IP address or another port would let a
 * client ID make this server probe arbitrary services.
 */
export function isMetadataDocumentClientId(clientId: string) {
  try {
    const url = new URL(clientId);

    return (
      url.protocol === "https:" &&
      url.port === "" &&
      !isIpLiteral(url.hostname) &&
      url.pathname !== "/" &&
      !url.hash &&
      !url.username &&
      !url.password &&
      clientId.length <= 512
    );
  } catch {
    return false;
  }
}

/** A host the URL parser left as an address: dotted IPv4 (it normalizes other forms to it) or bracketed IPv6. */
function isIpLiteral(hostname: string) {
  return hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/u.test(hostname);
}

/** The body, read until `maxBytes`; a longer one is cut off and refused. */
async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  what: string
) {
  const { bytes, complete } = await readBounded(body, maxBytes);

  if (!complete) {
    throw new OidcError("invalid_client", `${what} is too large`, 401);
  }

  return new TextDecoder().decode(bytes);
}

/** The algorithms a client may sign its assertions with; never none or HMAC. */
export const CLIENT_ASSERTION_ALGS = ["RS256", "PS256", "ES256"] as const;

const jwksSchema = z.object({
  keys: z.array(jsonObjectSchema).min(1).max(20),
});

/** What only signing clients use: a public client's document is read without it. */
const KEY_FIELDS = new Set([
  "token_endpoint_auth_signing_alg",
  "jwks_uri",
  "jwks",
]);

function withoutUnusedKeyFields(document: JsonObject) {
  if ((document.token_endpoint_auth_method ?? "none") !== "none") {
    return document;
  }

  return Object.fromEntries(
    Object.entries(document).filter(([key]) => !KEY_FIELDS.has(key))
  );
}

const metadataDocumentSchema = z
  .object({
    client_id: z.string(),
    client_name: clientNameSchema.optional(),
    redirect_uris: redirectUrisSchema,
    token_endpoint_auth_method: z
      .enum(["none", "private_key_jwt"])
      .default("none"),
    token_endpoint_auth_signing_alg: z.enum(CLIENT_ASSERTION_ALGS).optional(),
    jwks_uri: z
      .string()
      .refine(
        isMetadataDocumentClientId,
        "jwks_uri must be an HTTPS URL with a path on a named host"
      )
      .optional(),
    jwks: jwksSchema.optional(),
  })
  .refine(
    (document) =>
      document.token_endpoint_auth_method === "none" ||
      Boolean(document.jwks_uri) !== Boolean(document.jwks),
    {
      message: "private_key_jwt needs either jwks_uri or jwks",
      path: ["jwks_uri"],
    }
  );

/**
 * A JSON document a client publishes (its metadata, its keys): fetched
 * without following redirects, within a time and size limit, and nothing
 * about the other server's answer goes back to whoever named it.
 */
async function fetchClientJson(url: string, what: string) {
  let response: Response;

  try {
    response = await fetch(url, {
      headers: { accept: "application/json" },
      // Workers have no "error" mode; a redirect fails the status check below.
      redirect: "manual",
      signal: AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new OidcError("invalid_client", `${what} could not be fetched`, 401);
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new OidcError("invalid_client", `${what} could not be fetched`, 401);
  }

  const declared = Number(response.headers.get("content-length") ?? 0);

  if (declared > METADATA_DOCUMENT_MAX_BYTES) {
    await response.body?.cancel();
    throw new OidcError("invalid_client", `${what} is too large`, 401);
  }

  // Counted in bytes as they arrive, whatever the length header said.
  const text = await readLimited(
    response.body,
    METADATA_DOCUMENT_MAX_BYTES,
    what
  );

  try {
    const parsed: unknown = JSON.parse(text);

    return parsed;
  } catch {
    throw new OidcError("invalid_client", `${what} is not JSON`, 401);
  }
}

/** The keys a client publishes at its `jwks_uri`. */
export async function fetchClientKeys(jwksUri: string) {
  const parsed = jwksSchema.safeParse(
    await fetchClientJson(jwksUri, "The client's keys")
  );

  if (!parsed.success) {
    throw new OidcError("invalid_client", "The client's keys are invalid", 401);
  }

  return parsed.data.keys;
}

/** How a document's client signs its assertions, its keys read; null for a public client. */
async function assertionKeys(document: z.infer<typeof metadataDocumentSchema>) {
  if (document.token_endpoint_auth_method === "none") return null;
  const jwksUri = document.jwks_uri ?? null;

  return {
    alg: document.token_endpoint_auth_signing_alg ?? null,
    jwksUri,
    keys: jwksUri
      ? await fetchClientKeys(jwksUri)
      : (document.jwks?.keys ?? []),
    fetchedAt: Date.now(),
  } satisfies ClientAssertionKeys;
}

async function fetchMetadataDocument(clientId: string) {
  const json = await fetchClientJson(clientId, "The client metadata document");
  const object = jsonObjectSchema.safeParse(json);

  const parsed = metadataDocumentSchema.safeParse(
    object.success ? withoutUnusedKeyFields(object.data) : json
  );

  if (!parsed.success) {
    const error = clientMetadataError(parsed.error);
    throw new OidcError(
      "invalid_client",
      `Client metadata document: ${error.message}`,
      401
    );
  }

  if (parsed.data.client_id !== clientId) {
    throw new OidcError(
      "invalid_client",
      "The client metadata document names a different client_id",
      401
    );
  }

  return parsed.data;
}

async function resolveMetadataDocumentClient(
  db: Database,
  clientId: string,
  options: { refetch?: boolean } = {}
) {
  const [cached] = await db
    .select()
    .from(oidcClients)
    .where(eq(oidcClients.id, clientId))
    .limit(1);

  if (cached && cached.registration !== "metadata_document") {
    throw new OidcError("invalid_client", "Unknown OIDC client", 401);
  }

  if (cached && !cached.enabled) {
    throw new OidcError(
      "access_denied",
      "An administrator turned this app off for the workspace",
      403
    );
  }

  const age = cached?.metadataFetchedAt
    ? Date.now() - cached.metadataFetchedAt.getTime()
    : Infinity;

  if (cached && age < METADATA_DOCUMENT_TTL_MS && !options.refetch) {
    return cached;
  }

  let document: Awaited<ReturnType<typeof fetchMetadataDocument>>;
  let keys: ClientAssertionKeys | null;

  // The document or its keys out of reach for a while: the stored copy serves.
  try {
    document = await fetchMetadataDocument(clientId);
    keys = await assertionKeys(document);
  } catch (error) {
    if (cached && age < METADATA_DOCUMENT_STALE_MS) return cached;
    throw error;
  }

  const now = new Date();

  const values = {
    name: document.client_name ?? new URL(clientId).hostname,
    redirectUris: document.redirect_uris,
    assertionKeys: keys,
    metadataFetchedAt: now,
    updatedAt: now,
  };

  if (cached) {
    await db
      .update(oidcClients)
      .set(values)
      .where(eq(oidcClients.id, clientId));

    return { ...cached, ...values };
  }

  await db
    .insert(oidcClients)
    .values({
      id: clientId,
      ...values,
      clientType: "public",
      allowedScopes: defaultSelfRegisteredScopes(),
      trusted: false,
      enabled: true,
      registration: "metadata_document",
      createdByUserId: await registrationOwner(db),
      createdAt: now,
    })
    .onConflictDoNothing();

  return findEnabledClient(db, clientId);
}

/**
 * Reads a metadata-document client's document again now, for keys it may
 * have rotated; the stored client while it can't be read.
 */
export function refetchMetadataDocumentClient(db: Database, clientId: string) {
  return resolveMetadataDocumentClient(db, clientId, { refetch: true });
}

/** Looks up a client, fetching and caching it first when its ID is a metadata document URL. */
export function resolveClient(db: Database, clientId: string) {
  return isMetadataDocumentClientId(clientId)
    ? resolveMetadataDocumentClient(db, clientId)
    : findEnabledClient(db, clientId);
}

export type OAuthIdentity = {
  user: SessionUser;
  clientId: string;
  familyId: string;
  tokenHash: string;
  /** The token's scopes that the person may still use (oidc/scopes.ts), checked now. */
  scopes: string[];
};

/**
 * An OAuth access token for one of `resources` (RFC 8707: the MCP endpoint,
 * or a module's protected resource), as `validAccessToken` checks one. Its scopes come back narrowed
 * to what the person may do today, so a lost permission is lost to their
 * apps at once.
 */
export async function authenticateAccessToken(
  db: Database,
  rawToken: string,
  resources: readonly string[]
) {
  const token = await validAccessToken(
    db,
    rawToken,
    ({ resource }) => resource !== null && resources.includes(resource)
  );

  if (!token) return null;

  return {
    user: token.user,
    clientId: token.clientId,
    familyId: token.familyId,
    tokenHash: token.tokenHash,
    expiresAt: token.expiresAt,
    scopes: coveredScopes(token.user, token.scopes),
  };
}
