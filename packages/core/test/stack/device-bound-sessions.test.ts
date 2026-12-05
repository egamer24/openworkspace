import { afterEach, beforeAll, describe, expect, it } from "bun:test";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWK, JWTHeaderParameters } from "jose";
import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { hashToken } from "../../worker/lib/crypto.ts";

useFreshWorkspace();

const origin = "http://example.test";
const SESSION = "op_session_dev";
const BOUND = "op_bound_dev";

const instructions = z.object({
  session_identifier: z.string(),
  refresh_url: z.literal("/api/auth/session/refresh"),
  credentials: z.array(
    z.object({ type: z.literal("cookie"), name: z.string() })
  ),
});

/** A cookie's value from a response's Set-Cookie headers. */
function cookieFrom(response: Response, name: string) {
  for (const header of response.headers.getSetCookie()) {
    const [pair = ""] = header.split(";", 1);
    const [key, value] = pair.split("=", 2);

    if (key === name && value) return value;
  }

  return null;
}

/** A device holding one key, as Chrome keeps it in a TPM. */
async function device() {
  const { privateKey, publicKey } = await generateKeyPair("ES256");
  const jwk: JWK = await exportJWK(publicKey);

  return {
    /** A DBSC proof for `challenge`: with the key when registering, without when renewing. */
    proof: (challenge: string, withKey: boolean) => {
      const header: JWTHeaderParameters = { alg: "ES256", typ: "dbsc+jwt" };

      if (withKey) header.jwk = jwk;

      return new SignJWT({ jti: challenge })
        .setProtectedHeader(header)
        .sign(privateKey);
    },
  };
}

/** Signs in a new person and returns their session cookie and the registration offer's challenge. */
async function signIn(email: string) {
  const invited = await worker.fetch(
    new Request(`${origin}/api/admin/invitations`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: email, email }),
    })
  );

  const { accessLink } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(await invited.json());

  // Signed up, as their passkey would have them.
  await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(accessLink.userId)
    .run();

  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: accessLink.userId }),
    })
  );

  const offer = required(
    login.headers.get("secure-session-registration"),
    "a new session is offered device binding"
  );

  expect(offer).toStartWith('(ES256 RS256);path="/api/auth/session/register"');

  return {
    session: required(cookieFrom(login, SESSION), "a session cookie"),
    challenge: required(/challenge="([^"]+)"/u.exec(offer)?.[1], "a challenge"),
  };
}

let adminCookie = "";

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  const session = required(cookieFrom(bootstrap, SESSION), "an admin session");

  const challenge = required(
    /challenge="([^"]+)"/u.exec(
      bootstrap.headers.get("secure-session-registration") ?? ""
    )?.[1],
    "a challenge"
  );

  // Bound, so the administrator stays signed in whatever signIn.sessions says.
  const registered = await register(
    session,
    await (await device()).proof(challenge, true)
  );

  adminCookie = `${SESSION}=${session}; ${BOUND}=${required(
    cookieFrom(registered, BOUND),
    "the administrator's bound cookie"
  )}`;
});

const sessions = (cookie: string) =>
  worker.fetch(
    new Request(`${origin}/api/auth/sessions`, { headers: { cookie } })
  );

/** A DBSC request as the browser sends it, with the session cookie if it has it and, if given, a proof. */
function dbscRequest(
  path: string,
  session: string | null,
  proof: string | undefined,
  id?: string,
  from = origin
) {
  const headers = new Headers({ origin: from });

  if (session) headers.set("cookie", `${SESSION}=${session}`);

  if (proof) headers.set("secure-session-response", `"${proof}"`);

  // With a parameter, which a browser may add and the server ignores.
  if (id) headers.set("sec-secure-session-id", `"${id}";v="1"`);

  return worker.fetch(
    new Request(`${origin}/api/auth/session/${path}`, {
      method: "POST",
      headers,
    })
  );
}

const register = (session: string, proof?: string) =>
  dbscRequest("register", session, proof);

/**
 * A renewal as one another site's link to an app's sign-in starts: from
 * that site, without the session cookie (SameSite).
 */
const refresh = (id: string, proof?: string) =>
  dbscRequest("refresh", null, proof, id, "https://dashboard.stripe.com");

/** As if the moment after sign-in, and after the browser bound the session, had passed. */
const age = async (session: string) =>
  env.DB.prepare(
    `UPDATE sessions SET created_at = created_at - 120000,
       device_key = json_set(device_key, '$.boundAt', json_extract(device_key, '$.boundAt') - 120000)
     WHERE token_hash = ?`
  )
    .bind(await hashToken(session))
    .run();

describe("device-bound sessions", () => {
  it("leave a session no browser binds as it was, and offer it again on start-up", async () => {
    const { session } = await signIn("plain@example.test");
    const listed = await sessions(`${SESSION}=${session}`);

    expect(listed.status).toBe(200);
    await listed.body?.cancel();

    // Long after sign-in (a session from before, say), a browser that can binds it then.
    await age(session);

    const started = await worker.fetch(
      new Request(`${origin}/api/bootstrap?path=%2F&search=`, {
        headers: { cookie: `${SESSION}=${session}` },
      })
    );

    const challenge = required(
      /challenge="([^"]+)"/u.exec(
        started.headers.get("secure-session-registration") ?? ""
      )?.[1],
      "a registration offer on start-up"
    );

    await started.body?.cancel();

    const registered = await register(
      session,
      await (await device()).proof(challenge, true)
    );

    expect(registered.status).toBe(200);

    const bound = `${SESSION}=${session}; ${BOUND}=${required(
      cookieFrom(registered, BOUND),
      "a bound cookie"
    )}`;

    // The app's requests that left while it bound still count; later, not without the short cookie.
    const inFlight = await sessions(`${SESSION}=${session}`);

    expect(inFlight.status).toBe(200);
    await inFlight.body?.cancel();

    await age(session);

    const later = await sessions(`${SESSION}=${session}`);

    expect(later.status).toBe(401);
    await later.body?.cancel();

    // Bound, start-up offers nothing more.
    const again = await worker.fetch(
      new Request(`${origin}/api/bootstrap?path=%2F&search=`, {
        headers: { cookie: bound },
      })
    );

    expect(again.headers.get("secure-session-registration")).toBeNull();
    await again.body?.cancel();
  });

  it("bind a session to the device's key, renewed only by signing with it", async () => {
    const { session, challenge } = await signIn("bound@example.test");
    const laptop = await device();

    const registered = await register(
      session,
      await laptop.proof(challenge, true)
    );

    expect(registered.status).toBe(200);

    const { session_identifier: id, credentials } = instructions.parse(
      await registered.json()
    );

    expect(credentials).toEqual([{ type: "cookie", name: BOUND }]);

    const bound = required(cookieFrom(registered, BOUND), "a bound cookie");

    // A request that left before the browser had the short cookie still counts, just after sign-in.
    const inFlight = await sessions(`${SESSION}=${session}`);

    expect(inFlight.status).toBe(200);
    await inFlight.body?.cancel();

    await age(session);

    // Bound: the session cookie alone, as a thief would have it, signs in no one.
    const stolen = await sessions(`${SESSION}=${session}`);

    expect(stolen.status).toBe(401);
    await stolen.body?.cancel();

    const device_ = await sessions(`${SESSION}=${session}; ${BOUND}=${bound}`);

    expect(device_.status).toBe(200);
    await device_.body?.cancel();

    // Renewing: a challenge first, then the device signs it.
    const asked = await refresh(id);

    expect(asked.status).toBe(403);

    const renewal = required(
      /^"([^"]+)";id="([^"]+)"$/u.exec(
        asked.headers.get("secure-session-challenge") ?? ""
      ),
      "a challenge for this session"
    );

    expect(renewal[2]).toBe(id);
    await asked.body?.cancel();

    const renewed = await refresh(
      id,
      await laptop.proof(required(renewal[1], "the challenge"), false)
    );

    expect(renewed.status).toBe(200);
    await renewed.body?.cancel();

    const next = required(cookieFrom(renewed, BOUND), "a new bound cookie");

    const after = await sessions(`${SESSION}=${session}; ${BOUND}=${next}`);

    expect(after.status).toBe(200);
    await after.body?.cancel();

    // A short cookie of another session doesn't do for this one.
    const other = await signIn("other@example.test");

    const otherBound = required(
      cookieFrom(
        await register(
          other.session,
          await (await device()).proof(other.challenge, true)
        ),
        BOUND
      ),
      "the other session's bound cookie"
    );

    const swapped = await sessions(
      `${SESSION}=${session}; ${BOUND}=${otherBound}`
    );

    expect(swapped.status).toBe(401);
    await swapped.body?.cancel();

    // Another key can't renew it, and that ends the browser's attempt (not a 403).
    const thief = await device();
    const again = await refresh(id);

    const challengeAgain = required(
      /^"([^"]+)"/u.exec(
        again.headers.get("secure-session-challenge") ?? ""
      )?.[1],
      "a challenge"
    );

    await again.body?.cancel();

    const forged = await refresh(id, await thief.proof(challengeAgain, false));

    expect(forged.status).toBe(400);
    await forged.body?.cancel();
  });

  it("refuse a registration signed for another challenge, or a second one", async () => {
    const { session, challenge } = await signIn("twice@example.test");
    const other = await signIn("someone-else@example.test");
    const laptop = await device();

    for (const signed of ["not-the-challenge", other.challenge]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal after the other
      const wrong = await register(session, await laptop.proof(signed, true));

      expect(wrong.status).toBe(400);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await wrong.body?.cancel();
    }

    const right = await register(session, await laptop.proof(challenge, true));

    expect(right.status).toBe(200);
    await right.body?.cancel();

    const second = await register(
      session,
      await (await device()).proof(challenge, true)
    );

    expect(second.status).toBe(400);
    await second.body?.cancel();
  });

  describe('with signIn.sessions "device-bound"', () => {
    afterEach(() => hooks.call("signIn.sessions", "any"));

    const bootstrapOf = async (cookie: string) =>
      z
        .object({
          authenticated: z.boolean(),
          deviceBinding: z.enum(["pending", "required"]).nullable(),
        })
        .parse(
          await (
            await worker.fetch(
              new Request(`${origin}/api/bootstrap?path=%2F&search=`, {
                headers: { cookie },
              })
            )
          ).json()
        );

    it("sign in no one until the browser binds the session, and say why when it doesn't", async () => {
      await hooks.call("signIn.sessions", "device-bound");

      const { session, challenge } = await signIn("required@example.test");
      const cookie = `${SESSION}=${session}`;

      // Not even in the moment after sign-in, while the browser registers its key.
      const fresh = await sessions(cookie);

      expect(fresh.status).toBe(401);
      await fresh.body?.cancel();
      expect(await bootstrapOf(cookie)).toEqual({
        authenticated: false,
        deviceBinding: "pending",
      });

      // Bound, it signs in; a request that left before the short cookie came still waits.
      const registered = await register(
        session,
        await (await device()).proof(challenge, true)
      );

      expect(await bootstrapOf(cookie)).toEqual({
        authenticated: false,
        deviceBinding: "pending",
      });

      const bound = `${cookie}; ${BOUND}=${required(
        cookieFrom(registered, BOUND),
        "a bound cookie"
      )}`;

      expect(await bootstrapOf(bound)).toEqual({
        authenticated: true,
        deviceBinding: null,
      });

      // Never bound, the sign-in screen says why.
      const unbound = await signIn("unbound@example.test");

      await age(unbound.session);
      expect(await bootstrapOf(`${SESSION}=${unbound.session}`)).toEqual({
        authenticated: false,
        deviceBinding: "required",
      });
    });

    it("sign out sessions from before it that no browser bound", async () => {
      const { session } = await signIn("before@example.test");
      const before = `${SESSION}=${session}`;

      const signedIn = await sessions(before);

      expect(signedIn.status).toBe(200);
      await signedIn.body?.cancel();

      await hooks.call("signIn.sessions", "device-bound");

      const after = await sessions(before);

      expect(after.status).toBe(401);
      await after.body?.cancel();
    });
  });
});
