import { expect, it } from "bun:test";

import { z } from "zod";

import { hooks, useFreshWorkspace } from "../../testing/client.ts";
import { softwarePasskey } from "../fixtures/passkey.ts";

/**
 * The session cookie a deployment sets (worker/auth/session.ts). Every
 * other stack test runs on the local stack's http origin with the demo
 * sign-in on, where the cookie is the dev one; here the requests reach the
 * Worker on https with mock auth off, as a deployment's do.
 */

useFreshWorkspace();

const origin = "https://example.test";

const deployment = {
  ALLOW_MOCK_AUTH: "false",
  IDENTITY_PROVIDER_ORIGIN: origin,
};

const started = z.object({
  options: z.object({
    challenge: z.string(),
    rp: z.object({ id: z.string().optional() }).optional(),
    rpId: z.string().optional(),
  }),
  challengeId: z.string(),
});

type Passkey = Awaited<ReturnType<typeof softwarePasskey>>;

/** A ceremony step's body: who sets up, or a passkey's answer. */
type CeremonyBody = {
  name?: string;
  email?: string;
  challengeId?: string;
  response?:
    | Awaited<ReturnType<Passkey["register"]>>
    | Awaited<ReturnType<Passkey["authenticate"]>>;
};

const post = (path: string, body: CeremonyBody) =>
  hooks.fetchAndWait(
    `${origin}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    },
    deployment
  );

it("signs in with the __Host- cookie: Secure, HttpOnly, SameSite, Path=/, no Domain", async () => {
  const passkey = await softwarePasskey();

  const setup = started.parse(
    await (
      await post("/api/auth/bootstrap/options", {
        name: "Admin",
        email: "admin@example.test",
      })
    ).json()
  );

  const registered = await post("/api/auth/bootstrap/verify", {
    challengeId: setup.challengeId,
    response: await passkey.register(
      { challenge: setup.options.challenge, rp: setup.options.rp ?? {} },
      origin
    ),
  });

  expect(registered.status).toBe(200);

  const login = started.parse(
    await (await post("/api/auth/login/options", {})).json()
  );

  const signedIn = await post("/api/auth/login/verify", {
    challengeId: login.challengeId,
    response: await passkey.authenticate(login.options, origin),
  });

  expect(signedIn.status).toBe(200);

  const cookie = signedIn.headers.get("set-cookie") ?? "";
  const [nameValue = "", ...attributes] = cookie.split(/;\s*/u);

  expect(nameValue).toMatch(/^__Host-op_session=[^;]+$/u);
  expect(
    attributes.map((attribute) => attribute.split("=", 1)[0]?.toLowerCase())
  ).not.toContain("domain");
  expect(attributes).toContain("Secure");
  expect(attributes).toContain("HttpOnly");
  expect(attributes).toContain("SameSite=Lax");
  expect(attributes).toContain("Path=/");
});
