import { and, eq, gt, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { z } from "zod";

import { required } from "../../shared/invariant";
import { CORE_PATHS } from "../../shared/paths";
import { createDb } from "../db/client";
import { sessions, users } from "../db/schema";
import type { AppEnv } from "../env";
import { base64UrlToBytes, bytesToBase64Url, hashToken } from "../lib/crypto";
import {
  BOUND_COOKIE,
  BOUND_COOKIE_TTL_MS,
  CHALLENGE_TTL_MS,
  DEV_BOUND_COOKIE,
} from "./constants";
import { sessionCookie } from "./session";

/*
 * Device Bound Session Credentials (w3c.github.io/webappsec-dbsc): a
 * browser that keeps keys in secure hardware (Chrome, with a TPM on Windows or the Secure Enclave on a Mac) binds the
 * session to a key that never leaves the device. A bound session needs a
 * short cookie besides the session cookie, which the browser renews by
 * signing a challenge with that key; a stolen session cookie alone signs in
 * no one. Browsers without it keep signing in with the session cookie.
 *
 * The session keeps only the device's key. Challenges and short cookies are
 * signed with the workspace's SESSION_KEY for the session they belong to and
 * carry their own expiry, so checking one reads nothing and renewing one
 * writes nothing.
 */

export const DBSC_REGISTER_PATH = "/api/auth/session/register";
export const DBSC_REFRESH_PATH = "/api/auth/session/refresh";

/** Where the session cookie is read: a module's routes that read it are under /api. */
const SESSION_PATHS = [CORE_PATHS.api, CORE_PATHS.oauth, CORE_PATHS.saml];

type Signed = "challenge" | "bound";

function hmacKey(env: Pick<Env, "SESSION_KEY">) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(
      required(env.SESSION_KEY, "the Worker has a SESSION_KEY")
    ),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

const signedData = (kind: Signed, sessionId: string, until: number) =>
  new TextEncoder().encode(`dbsc.${kind}.${sessionId}.${until}`);

/** `until.mac`: good for `sessionId` until `until` (ms). */
async function sign(
  env: Pick<Env, "SESSION_KEY">,
  kind: Signed,
  sessionId: string,
  until: number
) {
  const mac = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env),
    signedData(kind, sessionId, until)
  );

  return `${until}.${bytesToBase64Url(new Uint8Array(mac))}`;
}

/** Whether `value` was signed as `kind` for `sessionId` and hasn't expired. */
async function signedFor(
  env: Pick<Env, "SESSION_KEY">,
  kind: Signed,
  sessionId: string,
  value: string | undefined
) {
  const match = /^(\d{1,15})\.([\w-]{43})$/u.exec(value ?? "");

  if (!match?.[1] || !match[2]) return false;
  const until = Number(match[1]);

  if (until <= Date.now()) return false;

  return crypto.subtle.verify(
    "HMAC",
    await hmacKey(env),
    base64UrlToBytes(match[2]),
    signedData(kind, sessionId, until)
  );
}

/** What the device signs, for this session, for a few minutes. */
export function deviceChallenge(
  env: Pick<Env, "SESSION_KEY">,
  sessionId: string
) {
  return sign(env, "challenge", sessionId, Date.now() + CHALLENGE_TTL_MS);
}

/**
 * A short cookie sent just before it expires may arrive just after: its
 * signature outlasts it by this much.
 */
const BOUND_COOKIE_SLACK_MS = 60_000;

/** Whether the request carries the short cookie of `sessionId`, unexpired. */
export function hasBoundCookie(c: Context<AppEnv>, sessionId: string) {
  return signedFor(
    c.env,
    "bound",
    sessionId,
    getCookie(c, boundCookie(c.req.raw, c.env).name)
  );
}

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

  // Its parameters, if any, are ignored.
  return trimmed.replace(/^"([^"\\]*)"(?:;.*)?$/su, "$1");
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

/** What a bound session keeps (sessions.device_key): the device's key, and when it was bound. */
const deviceBindingSchema = z.object({
  key: publicKeySchema,
  boundAt: z.number(),
});

function deviceBinding(stored: string) {
  return deviceBindingSchema.parse(JSON.parse(stored));
}

/**
 * Requests the app sent while the browser was binding the session left
 * without the short cookie it got with the binding: for this long after it,
 * one without counts as from before.
 */
const BINDING_IN_FLIGHT_MS = 15_000;

/** Whether the session was bound so recently that a request may not carry its short cookie yet. */
export function boundJustNow(stored: string) {
  return Date.now() - deviceBinding(stored).boundAt <= BINDING_IN_FLIGHT_MS;
}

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
 * Checks a DBSC proof's signature: a `dbsc+jwt` signed with the device's
 * key. At registration the key comes with it, in the JWT's header or
 * payload (the draft's text and example differ); later it is the key the
 * session was bound to. Returns the key and the challenge it signs (`jti`),
 * or null when the signature doesn't hold.
 */
async function verifyProof(jwt: string, bound: DevicePublicKey | null) {
  let header: ReturnType<typeof decodeProtectedHeader>;

  try {
    header = decodeProtectedHeader(jwt);
  } catch {
    return null;
  }

  const alg =
    header.alg === "ES256" || header.alg === "RS256" ? header.alg : null;

  const parsed = publicKeySchema.safeParse(
    bound ?? header.jwk ?? payloadKey(jwt)
  );

  if (
    !alg ||
    !parsed.success ||
    (parsed.data.kty === "EC") !== (alg === "ES256")
  ) {
    return null;
  }

  try {
    const { payload } = await jwtVerify(
      jwt,
      await importJWK(parsed.data, alg),
      { algorithms: [alg], typ: "dbsc+jwt" }
    );

    const challenge = z.string().safeParse(payload.jti);

    return { key: parsed.data, challenge: challenge.data ?? "" };
  } catch {
    return null;
  }
}

/** Where the bound cookie applies, and how to renew it, as the browser keeps it. */
function sessionInstructions(c: Context<AppEnv>, sessionId: string) {
  const cookie = boundCookie(c.req.raw, c.env);

  return {
    session_identifier: sessionId,
    refresh_url: DBSC_REFRESH_PATH,
    // The origin is the one the browser sent this to: behind a proxy, the
    // Worker's own URL may not be it.
    scope: {
      include_site: false,
      // Only what reads the session cookie waits for a renewal: the API and
      // the apps' sign-in. The pages and their code load meanwhile. (The
      // browser reads these last to first.)
      scope_specification: [
        { type: "exclude", path: "/" },
        ...SESSION_PATHS.map((path) => ({ type: "include", path })),
      ],
    },
    // An app's sign-in arrives from its own site (OIDC, SAML): without this,
    // the browser wouldn't renew the short cookie for it, and the person
    // would be asked for their passkey again.
    allowed_refresh_initiators: ["*"],
    credentials: [
      {
        type: "cookie",
        name: cookie.name,
        attributes: `Path=/;${cookie.options.secure ? " Secure;" : ""} HttpOnly; SameSite=Lax`,
      },
    ],
  };
}

/** Sets a new short cookie for the session and answers with how to renew it. */
async function issueBoundCookie(c: Context<AppEnv>, sessionId: string) {
  const cookie = boundCookie(c.req.raw, c.env);

  setCookie(
    c,
    cookie.name,
    await sign(
      c.env,
      "bound",
      sessionId,
      Date.now() + BOUND_COOKIE_TTL_MS + BOUND_COOKIE_SLACK_MS
    ),
    cookie.options
  );

  return c.json(sessionInstructions(c, sessionId));
}

/** A session while it is valid: by the request's session cookie, or by its id. */
async function validSession(
  c: Context<AppEnv>,
  by: { tokenHash: string } | { id: string }
) {
  const [row] = await createDb(c.env.DB)
    .select({ id: sessions.id, deviceKey: sessions.deviceKey })
    .from(sessions)
    .innerJoin(users, eq(sessions.userId, users.id))
    .where(
      and(
        "id" in by
          ? eq(sessions.id, by.id)
          : eq(sessions.tokenHash, by.tokenHash),
        gt(sessions.expiresAt, new Date()),
        eq(users.status, "active")
      )
    )
    .limit(1);

  return row ?? null;
}

/**
 * The browser registers a key for the session it was offered one for at
 * sign-in. A 4xx other than 403 tells it to give up: the session then
 * stays as it was, signed in with its cookie alone.
 */
export async function registerDeviceSession(c: Context<AppEnv>) {
  const token = getCookie(c, sessionCookie(c.req.raw, c.env).name);

  const session = token
    ? await validSession(c, { tokenHash: await hashToken(token) })
    : null;

  const proof = sfString(c.req.header("secure-session-response"));
  const refused = () => c.json({ continue: false }, 400);

  if (!session || session.deviceKey || !proof) return refused();

  const verified = await verifyProof(proof, null);

  if (
    !verified ||
    !(await signedFor(c.env, "challenge", session.id, verified.challenge))
  ) {
    return refused();
  }

  // A session binds once: a second registration changes nothing.
  const [bound] = await createDb(c.env.DB)
    .update(sessions)
    .set({
      deviceKey: JSON.stringify({ key: verified.key, boundAt: Date.now() }),
    })
    .where(and(eq(sessions.id, session.id), isNull(sessions.deviceKey)))
    .returning({ id: sessions.id });

  if (!bound) return refused();

  return issueBoundCookie(c, session.id);
}

/**
 * The browser renews the short cookie: first without a proof, to get a
 * challenge (403), then with the challenge signed by the device's key. A
 * session signed out or revoked answers 401, which ends it in the browser.
 *
 * The session is the one the browser names, and the device's signature is
 * what proves it: the renewal may come from another site's link to an app's
 * sign-in, without the session cookie (SameSite).
 */
export async function refreshDeviceSession(c: Context<AppEnv>) {
  const sessionId = sfString(c.req.header("sec-secure-session-id"));
  const session = sessionId ? await validSession(c, { id: sessionId }) : null;

  if (!session?.deviceKey) {
    return c.json({ continue: false }, 401);
  }

  const proof = sfString(c.req.header("secure-session-response"));

  const challengeAgain = async () => {
    c.header(
      "Secure-Session-Challenge",
      `"${await deviceChallenge(c.env, session.id)}";id="${session.id}"`
    );

    return c.body(null, 403);
  };

  if (!proof) return challengeAgain();

  const verified = await verifyProof(
    proof,
    deviceBinding(session.deviceKey).key
  );

  // Another key: the end of this session in the browser.
  if (!verified) return c.json({ continue: false }, 400);

  // The device's own signature over an expired challenge gets a new one.
  if (!(await signedFor(c.env, "challenge", session.id, verified.challenge))) {
    return challengeAgain();
  }

  return issueBoundCookie(c, session.id);
}
