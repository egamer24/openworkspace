import { afterEach, beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { BE, BS, softwarePasskey, UP, UV } from "../fixtures/passkey.ts";

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";

const invitation = z.object({ accessLink: z.object({ url: z.string() }) });

const registrationStart = z.object({
  options: z.object({
    challenge: z.string(),
    rp: z.object({ id: z.string().optional() }),
  }),
  challengeId: z.string(),
});

const errorResponse = z.object({ error: z.object({ message: z.string() }) });

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  adminCookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "sign-up sets a session cookie"
  );
});

afterEach(() => hooks.call("signIn.passkeys", "any"));

/** Invites someone and registers a passkey with these authenticator flags at their link. */
async function register(name: string, flags: number) {
  const invited = await worker.fetch(
    new Request(`${origin}/api/admin/invitations`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name, email: `${name}@example.test` }),
    })
  );

  const token = required(
    new URL(invitation.parse(await invited.json()).accessLink.url).pathname
      .split("/")
      .at(-1),
    "an access link ends in its token"
  );

  const options = await worker.fetch(
    new Request(`${origin}/api/auth/invitation/${token}/options`, {
      method: "POST",
    })
  );

  const started = registrationStart.parse(await options.json());

  const response = await (
    await softwarePasskey()
  ).register(started.options, origin, { flags });

  return worker.fetch(
    new Request(`${origin}/api/auth/invitation/${token}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ challengeId: started.challengeId, response }),
    })
  );
}

const passkeysOf = (email: string) =>
  env.DB.prepare(
    "SELECT count(*) AS n FROM passkey_credentials c JOIN users u ON u.id = c.user_id WHERE u.email = ?"
  )
    .bind(email)
    .first("n");

describe("signIn.passkeys", () => {
  it("takes synced passkeys by default", async () => {
    expect((await register("synced", UP | UV | BE | BS)).status).toBe(200);
    expect(await passkeysOf("synced@example.test")).toBe(1);
  });

  it('takes only passkeys that stay on one device when "device-bound"', async () => {
    await hooks.call("signIn.passkeys", "device-bound");

    const synced = await register("cloud", UP | UV | BE | BS);

    expect(synced.status).toBe(400);
    expect(errorResponse.parse(await synced.json()).error.message).toContain(
      "only passkeys that stay on one device"
    );
    expect(await passkeysOf("cloud@example.test")).toBe(0);

    expect((await register("key", UP | UV)).status).toBe(200);
    expect(await passkeysOf("key@example.test")).toBe(1);
  });
});
