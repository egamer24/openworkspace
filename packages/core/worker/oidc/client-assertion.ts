import { and, eq, sql } from "drizzle-orm";
import { createLocalJWKSet, decodeJwt, errors, jwtVerify } from "jose";
import { z } from "zod";

import type { Database } from "../db/client";
import type { ClientAssertionKeys } from "../db/json";
import { oidcClientAssertions, oidcClients } from "../db/schema";
import { OidcError } from "./errors";
import {
  CLIENT_ASSERTION_ALGS,
  fetchClientKeys,
  isMetadataDocumentClientId,
  METADATA_DOCUMENT_TTL_MS,
  refetchMetadataDocumentClient,
} from "./mcp-clients";
import type { OidcClient } from "./service";

/** RFC 7523 section 2.2: a client assertion is a JWT bearer. */
export const CLIENT_ASSERTION_TYPE =
  "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

/** An assertion may live this long at most, so its `jti` is kept no longer. */
const MAX_ASSERTION_LIFETIME_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

/** Keys are read again for an unknown key at most this often. */
const KEY_REFRESH_INTERVAL_MS = 60 * 1000;

const claimsSchema = z.object({
  jti: z.string().min(1).max(200),
  exp: z.number(),
});

function failed(): never {
  throw new OidcError("invalid_client", "Client authentication failed", 401);
}

/** The client an assertion names, read before it is checked (RFC 7523 section 3). */
export function assertionIssuer(assertion: string) {
  try {
    const { iss } = decodeJwt(assertion);

    return iss ?? null;
  } catch {
    return null;
  }
}

async function verifyWith(
  keys: ClientAssertionKeys,
  assertion: string,
  clientId: string,
  audiences: string[]
) {
  const jwks = createLocalJWKSet({ keys: keys.keys });

  const options = {
    algorithms: keys.alg ? [keys.alg] : [...CLIENT_ASSERTION_ALGS],
    issuer: clientId,
    subject: clientId,
    audience: audiences,
    requiredClaims: ["exp", "jti"],
    clockTolerance: CLOCK_SKEW_SECONDS,
  };

  try {
    return await jwtVerify(assertion, jwks, options);
  } catch (error) {
    if (!(error instanceof errors.JWKSMultipleMatchingKeys)) throw error;

    // No `kid` and several keys that fit (a rotation): any one of them may have signed.
    for await (const key of error) {
      try {
        return await jwtVerify(assertion, key, options);
      } catch (keyError) {
        if (!(keyError instanceof errors.JWSSignatureVerificationFailed)) {
          throw keyError;
        }
      }
    }

    throw error;
  }
}

/** Writes keys over the ones this request read, so a metadata refresh meanwhile wins. */
async function storeKeys(
  db: Database,
  clientId: string,
  read: ClientAssertionKeys,
  keys: ClientAssertionKeys
) {
  await db
    .update(oidcClients)
    .set({ assertionKeys: keys })
    .where(
      and(
        eq(oidcClients.id, clientId),
        sql`json_extract(${oidcClients.assertionKeys}, '$.fetchedAt') = ${read.fetchedAt}`
      )
    );
}

/**
 * The client's keys read again: its `jwks_uri` while its metadata document
 * is fresh, else the document itself (keys listed in it, a moved
 * `jwks_uri`). `read` itself when they can't be read.
 */
async function freshKeys(
  db: Database,
  client: OidcClient,
  read: ClientAssertionKeys
) {
  const documentAge = client.metadataFetchedAt
    ? Date.now() - client.metadataFetchedAt.getTime()
    : Infinity;

  if (read.jwksUri && documentAge < METADATA_DOCUMENT_TTL_MS) {
    const fetched = await fetchClientKeys(read.jwksUri).catch(() => null);

    if (!fetched) return read;
    const keys = { ...read, keys: fetched, fetchedAt: Date.now() };
    await storeKeys(db, client.id, read, keys);

    return keys;
  }

  if (!isMetadataDocumentClientId(client.id)) return read;

  const refreshed = await refetchMetadataDocumentClient(db, client.id).catch(
    () => null
  );

  // The stored copy back (the document out of reach) is no new read.
  return refreshed?.assertionKeys &&
    refreshed.assertionKeys.fetchedAt !== read.fetchedAt
    ? refreshed.assertionKeys
    : read;
}

/**
 * A stored metadata-document client that authenticates otherwise than
 * stored (an assertion without keys, or none with them) may have switched
 * its document to or from `private_key_jwt` since it was read: the document
 * is read again before the request is refused, at most once a minute.
 */
export async function withSwitchedAuthentication(
  db: Database,
  client: OidcClient,
  presentsAssertion: boolean
) {
  if (
    Boolean(client.assertionKeys) === presentsAssertion ||
    !isMetadataDocumentClientId(client.id)
  ) {
    return client;
  }

  const lastRead = client.metadataFetchedAt?.getTime() ?? 0;

  if (Date.now() - lastRead < KEY_REFRESH_INTERVAL_MS) return client;

  return await refetchMetadataDocumentClient(db, client.id).catch(() => client);
}

/**
 * Checks a `private_key_jwt` client assertion (RFC 7523, OpenID Connect
 * Core section 9): signed by one of the keys the client's metadata document
 * names, issued by and about the client, for this server, short-lived, and
 * not seen before. When no key it holds verifies, the keys (or the whole
 * document, once it is a day old or lists them itself) are read again, at
 * most once a minute, so a client can rotate them.
 */
export async function verifyClientAssertion(
  db: Database,
  client: OidcClient & { assertionKeys: ClientAssertionKeys },
  assertion: string,
  audiences: string[]
) {
  let keys = client.assertionKeys;
  let verified: Awaited<ReturnType<typeof verifyWith>>;

  try {
    verified = await verifyWith(keys, assertion, client.id, audiences);
  } catch (error) {
    const keyMismatch =
      error instanceof errors.JWKSNoMatchingKey ||
      error instanceof errors.JWKSMultipleMatchingKeys ||
      error instanceof errors.JWSSignatureVerificationFailed;

    if (!keyMismatch || Date.now() - keys.fetchedAt < KEY_REFRESH_INTERVAL_MS) {
      failed();
    }

    const read = keys;
    keys = await freshKeys(db, client, read);

    if (keys === read) {
      // A failed read counts too, so unknown keys can't make every request fetch.
      keys = { ...read, fetchedAt: Date.now() };
      await storeKeys(db, client.id, read, keys);
      failed();
    }

    verified = await verifyWith(keys, assertion, client.id, audiences).catch(
      failed
    );
  }

  const claims = claimsSchema.safeParse(verified.payload);

  if (!claims.success) failed();
  const expiresAt = claims.data.exp * 1000;

  if (expiresAt - Date.now() > MAX_ASSERTION_LIFETIME_MS) failed();
  // Kept while the clock tolerance still lets the assertion through.
  const keptUntil = expiresAt + CLOCK_SKEW_SECONDS * 1000;

  // Used once: a replayed assertion finds its jti already kept.
  const [kept] = await db
    .insert(oidcClientAssertions)
    .values({
      clientId: client.id,
      jti: claims.data.jti,
      expiresAt: new Date(keptUntil),
    })
    .onConflictDoNothing()
    .returning({ jti: oidcClientAssertions.jti });

  if (!kept) failed();
}
