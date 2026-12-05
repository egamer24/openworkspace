import { and, eq, gt, isNotNull, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { z } from "zod";

import { createDb } from "../db/client";
import { sessions, users } from "../db/schema";
import type { AppEnv } from "../env";
import { hashToken, randomToken } from "../lib/crypto";
import {
  BOUND_COOKIE,
  BOUND_COOKIE_TTL_MS,
  CHALLENGE_TTL_MS,
  DEV_BOUND_COOKIE,
} from "./constants";
import { sessionCookie } from "./session";

/*
 * Device Bound Session Credentials (w3c.github.io/webappsec-dbsc): a
 * browser that keeps keys in secure hardware (Chrome with a TPM) binds the
 * session to a key that never leaves the device. A bound session needs a
 * short cookie besides the session cookie, which the browser renews by
 * signing a challenge with that key; a stolen session cookie alone signs in
 * no one. Browsers without it keep signing in with the session cookie.
 */

export const DBSC_REGISTER_PATH = "/api/auth/session/register";
export const DBSC_REFRESH_PATH = "/api/auth/session/refresh";

/** The session's registration offer, sent with the cookie of a new session. */
export function dbscRegistrationHeader(challenge: string) {
  return `(ES256 RS256);path="${DBSC_REGISTER_PATH}";challenge="${challenge}"`;
}

/** The short cookie's name and attributes, as the session cookie's (`sessionCookie`). */
export function boundCookie(
  request: Request,
  env: Pick<AppEnv["Bindings"], "ALLOW_MOCK_AUTH">
) {
  const session = sessionCookie(request, env);

  return {
    name: session.options.secure ? BOUND_COOKIE : DEV_BOUND_COOKIE,
    options: { ...session.options, maxAge: BOUND_COOKIE_TTL_MS / 1000 },
  };
}

/** A structured-field string header's value, unquoted; a bare value as it is. */
function sfString(value: string | undefined) {
  const trimmed = value?.trim();

  if (!trimmed) return null;

  return trimmed.replace(/^"(.*)"(?:;.*)?$/su, "$1");
}

const publicKeySchema = z.union([
  z
    .object({
      kty: z.literal("EC"),
      crv: z.literal("P-256"),
      x: z.string(),
      y: z.string(),
    })
    .transform(({ kty, crv, x, y }) => ({ kty, crv, x, y })),
  z
    .object({ kty: z.literal("RSA"), n: z.string(), e: z.string() })
    .transform(({ kty, n, e }) => ({ kty, n, e })),
]);

type DevicePublicKey = z.output<typeof publicKeySchema>;

class ProofError extends Error {}

/** The key a registration's payload carries, as the draft's example puts it. */
function payloadKey(jwt: string) {
  try {
    const payload = decodeJwt(jwt);

    return payload.jwk ?? payload.key;
  } catch {
    return undefined;
  }
}

/**
 * Checks a DBSC proof: a `dbsc+jwt` signed with the device's key whose
 * `jti` is the challenge. At registration the key comes with it, in the
 * JWT's header or payload (the draft's text and example differ); later it
 * is the key the session was bound to.
 */
async function verifyProof(
  jwt: string,
  challenge: string,
  bound: DevicePublicKey | null
) {
  let header: ReturnType<typeof decodeProtectedHeader>;

  try {
    header = decodeProtectedHeader(jwt);
  } catch {
    throw new ProofError("The proof is not a JWT");
  }

  const alg =
    header.alg === "ES256" || header.alg === "RS256" ? header.alg : null;

  if (!alg) throw new ProofError("The proof's algorithm is not ES256 or RS256");

  const offered = bound ?? header.jwk ?? payloadKey(jwt);

  const parsed = publicKeySchema.safeParse(offered);

  if (!parsed.success || (parsed.data.kty === "EC") !== (alg === "ES256")) {
    throw new ProofError("The proof's key doesn't match its algorithm");
  }

  try {
    const { payload } = await jwtVerify(
      jwt,
      await importJWK(parsed.data, alg),
      {
        algorithms: [alg],
        typ: "dbsc+jwt",
      }
    );

    if (payload.jti !== challenge) {
      throw new ProofError("The proof signs another challenge");
    }
  } catch (error) {
    if (error instanceof ProofError) throw error;

    throw new ProofError("The proof's signature is not valid");
  }

  return parsed.data;
}

/** Where the bound cookie applies, and how to renew it, as the browser keeps it. */
function sessionInstructions(c: Context<AppEnv>, sessionId: string) {
  const cookie = boundCookie(c.req.raw, c.env);

  return {
    session_identifier: sessionId,
    refresh_url: DBSC_REFRESH_PATH,
    scope: {
      origin: new URL(c.req.url).origin,
      include_site: false,
      // The app's built files need no session; their requests don't wait for a renewal.
      scope_specification: [{ type: "exclude", path: "/assets" }],
    },
    credentials: [
      {
        type: "cookie",
        name: cookie.name,
        attributes: `Path=/;${cookie.options.secure ? " Secure;" : ""} HttpOnly; SameSite=Lax`,
      },
    ],
  };
}

/** A new short cookie for the session, its hash written alongside. */
async function issueBoundCookie(c: Context<AppEnv>) {
  const token = randomToken();
  const cookie = boundCookie(c.req.raw, c.env);
  setCookie(c, cookie.name, token, cookie.options);

  return {
    boundTokenHash: await hashToken(token),
    boundUntil: new Date(Date.now() + BOUND_COOKIE_TTL_MS),
  };
}

/** The session of the request's session cookie, while it is valid. */
async function currentSession(c: Context<AppEnv>, id?: string) {
  const token = getCookie(c, sessionCookie(c.req.raw, c.env).name);

  if (!token) return null;
  const db = createDb(c.env.DB);

  const [row] = await db
    .select({
      id: sessions.id,
      deviceKey: sessions.deviceKey,
      deviceChallenge: sessions.deviceChallenge,
      deviceChallengeAt: sessions.deviceChallengeAt,
    })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(
        eq(sessions.tokenHash, await hashToken(token)),
        gt(sessions.expiresAt, new Date()),
        eq(users.status, "active"),
        ...(id ? [eq(sessions.id, id)] : [])
      )
    )
    .limit(1);

  return row ?? null;
}

const fresh = (at: Date | null) =>
  at !== null && Date.now() - at.getTime() < CHALLENGE_TTL_MS;

/**
 * The browser registers a key for the session it was offered one for at
 * sign-in. A 4xx other than 403 tells it to give up: the session then
 * stays as it was, signed in with its cookie alone.
 */
export async function registerDeviceSession(c: Context<AppEnv>) {
  const session = await currentSession(c);
  const proof = sfString(c.req.header("secure-session-response"));

  if (
    !session ||
    session.deviceKey ||
    !session.deviceChallenge ||
    !fresh(session.deviceChallengeAt) ||
    !proof
  ) {
    return c.json({ continue: false }, 400);
  }

  let key: DevicePublicKey;

  try {
    key = await verifyProof(proof, session.deviceChallenge, null);
  } catch {
    return c.json({ continue: false }, 400);
  }

  const bound = await issueBoundCookie(c);

  await createDb(c.env.DB)
    .update(sessions)
    .set({
      deviceKey: JSON.stringify(key),
      deviceChallenge: null,
      deviceChallengeAt: null,
      ...bound,
    })
    .where(and(eq(sessions.id, session.id), isNull(sessions.deviceKey)));

  return c.json(sessionInstructions(c, session.id));
}

/**
 * The browser renews the short cookie: first without a proof, to get a
 * challenge (403), then with the challenge signed by the device's key. A
 * session signed out or revoked answers 401, which ends it in the browser.
 */
export async function refreshDeviceSession(c: Context<AppEnv>) {
  const sessionId = sfString(c.req.header("sec-secure-session-id"));
  const session = sessionId ? await currentSession(c, sessionId) : null;

  if (!session?.deviceKey) {
    return c.json({ continue: false }, 401);
  }

  const db = createDb(c.env.DB);
  const proof = sfString(c.req.header("secure-session-response"));

  const challengeAgain = async () => {
    const challenge = randomToken();
    await db
      .update(sessions)
      .set({ deviceChallenge: challenge, deviceChallengeAt: new Date() })
      .where(eq(sessions.id, session.id));
    c.header("Secure-Session-Challenge", `"${challenge}";id="${session.id}"`);

    return c.body(null, 403);
  };

  if (!proof || !session.deviceChallenge || !fresh(session.deviceChallengeAt)) {
    return challengeAgain();
  }

  const key = publicKeySchema.parse(JSON.parse(session.deviceKey));

  try {
    await verifyProof(proof, session.deviceChallenge, key);
  } catch (error) {
    // An older challenge (two renewals at once) gets a new one; a wrong key, the end.
    if (
      error instanceof ProofError &&
      error.message.includes("another challenge")
    ) {
      return challengeAgain();
    }

    return c.json({ continue: false }, 400);
  }

  const bound = await issueBoundCookie(c);

  await db
    .update(sessions)
    .set({ deviceChallenge: null, deviceChallengeAt: null, ...bound })
    .where(and(eq(sessions.id, session.id), isNotNull(sessions.deviceKey)));

  return c.json(sessionInstructions(c, session.id));
}
