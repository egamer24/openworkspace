import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import { mcpAccessToken } from "../../testing/mcp-oauth.ts";

/**
 * What an app's OAuth token reaches (worker/auth/oauth-scopes.ts): a route
 * must declare its scopes, every one declared along its path is needed,
 * and a percent-encoded path is checked as the route it matches. The
 * stacked declarations are the scope probe's (scope-probe.ts).
 */

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";

const errorResponse = z.object({ error: z.object({ message: z.string() }) });

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "sign-up sets a session cookie"
  );
});

const tokenFor = async (scope: string) =>
  (await mcpAccessToken(adminCookie, { scope })).accessToken;

function get(path: string, token: string) {
  return worker.fetch(
    new Request(`${origin}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  );
}

/** The scopes a refusal's WWW-Authenticate names, or null for another answer. */
async function missingScope(response: Response) {
  const header = response.headers.get("www-authenticate");
  await response.body?.cancel();

  if (response.status !== 403) return `status ${response.status}`;

  return header?.match(/scope="([^"]*)"/u)?.[1] ?? null;
}

describe("an app's OAuth token", () => {
  it("is refused on a route that declares no scope, which a session reaches", async () => {
    const token = await tokenFor("probe.read probe.write");
    const refused = await get("/api/unscoped", token);

    expect(refused.status).toBe(403);
    expect(errorResponse.parse(await refused.json()).error.message).toBe(
      "This is not available to apps signed in with OAuth"
    );

    const session = await worker.fetch(
      new Request(`${origin}/api/unscoped`, {
        headers: { cookie: adminCookie },
      })
    );

    expect(session.status).toBe(200);
    await session.body?.cancel();
  });

  it("needs every scope declared along the route's path", async () => {
    const [read, write, both] = await Promise.all(
      ["probe.read", "probe.write", "probe.read probe.write"].map(tokenFor)
    );

    const answers = (token: string) =>
      Promise.all(
        ["/api/probe/read", "/api/probe/write", "/api/probe/handled"].map(
          async (path) => missingScope(await get(path, token))
        )
      );

    // A 200 has no WWW-Authenticate to read.
    expect(await answers(required(read, "a token"))).toEqual([
      "status 200",
      "probe.write",
      "probe.write",
    ]);
    expect(await answers(required(write, "a token"))).toEqual([
      "probe.read",
      "probe.read",
      "probe.read",
    ]);
    expect(await answers(required(both, "a token"))).toEqual([
      "status 200",
      "status 200",
      "status 200",
    ]);
  });

  it("is checked on a percent-encoded path as on the route it matches", async () => {
    const { id: personId } = required(
      await env.DB.prepare("SELECT id FROM users").first<{ id: string }>(),
      "the administrator signed up"
    );

    const [teams, people, read] = await Promise.all(
      ["admin.teams", "admin.people", "probe.read"].map(tokenFor)
    );

    const patch = (path: string, token: string) =>
      worker.fetch(
        new Request(`${origin}${path}`, {
          method: "PATCH",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ name: "Admin" }),
        })
      );

    const paths = [
      `/api/admin/users/${personId}`,
      `/api/%61dmin/users/${personId}`,
      `/api/admin/%75sers/${personId}`,
    ];

    const outcomes = (token: string) =>
      Promise.all(
        paths.map(async (path) => missingScope(await patch(path, token)))
      );

    expect(await outcomes(required(teams, "a token"))).toEqual(
      paths.map(() => "admin.people")
    );
    expect(await outcomes(required(people, "a token"))).toEqual(
      paths.map(() => "status 200")
    );
    expect(
      await Promise.all(
        ["/api/probe/write", "/api/probe/%77rite"].map(async (path) =>
          missingScope(await get(path, required(read, "a token")))
        )
      )
    ).toEqual(["probe.write", "probe.write"]);
  });

  it("acts on another administrator only with admin.access", async () => {
    await env.DB.prepare(
      "INSERT INTO users (email, id, name, role, status) VALUES ('usr_other_admin@example.test', 'usr_other_admin', 'Other admin', 'admin', 'active')"
    ).run();

    const [people, access] = await Promise.all(
      ["admin.people", "admin.people admin.access"].map(tokenFor)
    );

    const disable = async (token: string) =>
      missingScope(
        await worker.fetch(
          new Request(`${origin}/api/admin/users/usr_other_admin`, {
            method: "PATCH",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ status: "disabled" }),
          })
        )
      );

    expect(await disable(required(people, "a token"))).toBe("admin.access");
    expect(await disable(required(access, "a token"))).toBe("status 200");
  });
});
