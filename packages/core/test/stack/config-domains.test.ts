import { expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

const origin = "http://example.test";

function call(
  cookie: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const headers = new Headers({ cookie, origin });

  if (init.json !== undefined) headers.set("content-type", "application/json");

  return worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );
}

function bootstrap(email: string) {
  return worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email }),
    })
  );
}

const refusal =
  "Use an address on one of the workspace's domains: example.test, secondary.test";

const adminState = z.object({ domains: z.array(z.string()) });

const errorBody = z.object({ error: z.object({ message: z.string() }) });

/** The first administrator's session, from the first test's setup. */
let cookie = "";

it("sets up on a configured domain only, the first one listed being primary", async () => {
  // Before setup, the screen learns the domains the first address may use, primary first.
  const before = await worker.fetch(new Request(`${origin}/api/bootstrap`));

  expect(await before.json()).toMatchObject({
    needsBootstrap: true,
    setupDomains: ["example.test", "secondary.test"],
  });

  const outside = await bootstrap("admin@elsewhere.test");
  expect(outside.status).toBe(400);
  expect(errorBody.parse(await outside.json()).error.message).toBe(refusal);

  // The second listed domain is allowed too; the config keeps the first primary.
  const setup = await bootstrap("Admin@Secondary.TEST");
  expect(setup.status).toBe(200);
  cookie = required(
    setup.headers.get("set-cookie")?.split(";", 1)[0],
    "setting up signs in"
  );
  await setup.body?.cancel();

  const after = await worker.fetch(new Request(`${origin}/api/bootstrap`));

  expect(await after.json()).toMatchObject({
    needsBootstrap: false,
    setupDomains: [],
  });

  // They sign in as the address, lowercase; nothing copies the list into D1.
  expect(await env.DB.prepare("SELECT email FROM users").first("email")).toBe(
    "admin@secondary.test"
  );

  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'domains'"
  ).all();

  expect(tables.results).toEqual([]);

  const state = adminState.parse(
    await (await call(cookie, "/api/admin/state")).json()
  );

  expect(state.domains).toEqual(["example.test", "secondary.test"]);
});

it("invites no one outside the configured domains", async () => {
  const invitation = await call(cookie, "/api/admin/invitations", {
    method: "POST",
    json: { name: "Sam", email: "sam@removed.test" },
  });

  expect(invitation.status).toBe(400);
  expect(errorBody.parse(await invitation.json()).error.message).toBe(refusal);
});
