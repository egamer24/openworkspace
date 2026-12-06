import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { useFreshWorkspace, worker } from "../../testing/client.ts";
import { mcpAccessToken, MCP_TEST_ORIGIN } from "../../testing/mcp-oauth.ts";

/**
 * A module's own OAuth protected resource (`protectedResources`), as mail
 * serves JMAP: the scope probe's at /probe (scope-probe.ts). A token for it
 * works there and nowhere else, nothing else's works there, and it carries
 * only the probe's scopes.
 */

useFreshWorkspace();

const origin = MCP_TEST_ORIGIN;
const resource = `${origin}/probe`;
let cookie = "";

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "sign-up sets a session cookie"
  );
});

const whoami = z.object({ ok: z.literal(true), scopes: z.array(z.string()) });

function get(path: string, token?: string) {
  return worker.fetch(
    new Request(`${origin}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    })
  );
}

/** A response's status, its body read and dropped. */
async function status(response: Response) {
  await response.body?.cancel();

  return response.status;
}

function refresh(
  token: { refreshToken?: string; clientId: string },
  resourceUri: string
) {
  return worker.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: required(
          token.refreshToken,
          "offline_access gives a refresh token"
        ),
        client_id: token.clientId,
        resource: resourceUri,
      }),
    })
  );
}

describe("a module's protected resource", () => {
  it("publishes its metadata and points a client without a token at it", async () => {
    const metadata = await get("/.well-known/oauth-protected-resource/probe");
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toEqual({
      resource,
      authorization_servers: [origin],
      scopes_supported: ["probe.read", "probe.write", "offline_access"],
      bearer_methods_supported: ["header"],
      resource_name: "Scope probe",
    });

    expect(
      await status(await get("/.well-known/oauth-protected-resource/nothing"))
    ).toBe(404);

    const anonymous = await get("/probe/whoami");
    expect(await status(anonymous)).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/probe", scope="probe.read probe.write"`
    );
  });

  it("takes a token issued for it or the MCP endpoint, and no other", async () => {
    const probe = await mcpAccessToken(cookie, {
      scope: "probe.read offline_access",
      resource,
    });

    const mcp = await mcpAccessToken(cookie, {
      scope: "probe.read admin.people",
    });

    const own = await get("/probe/whoami", probe.accessToken);
    expect(whoami.parse(await own.json()).scopes).toEqual(["probe.read"]);

    // The MCP endpoint's token, as an app that names no resource gets:
    // with the probe's scopes alone.
    const fromMcp = await get("/probe/whoami", mcp.accessToken);
    expect(whoami.parse(await fromMcp.json()).scopes).toEqual(["probe.read"]);

    // And the probe's token reaches neither the account API nor MCP.
    expect(await status(await get("/api/probe/read", probe.accessToken))).toBe(
      401
    );
    expect(
      await status(
        await worker.fetch(
          new Request(`${origin}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${probe.accessToken}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          })
        )
      )
    ).toBe(401);

    // A refresh stays with it: another resource, or one nobody serves here
    // (JMAP comes with mail), is refused.
    const refusals = await Promise.all(
      [`${origin}/mcp`, `${origin}/jmap`].map(async (other) => {
        const refused = await refresh(probe, other);

        return { status: refused.status, body: await refused.json() };
      })
    );

    for (const refused of refusals) {
      expect(refused).toMatchObject({
        status: 400,
        body: { error: "invalid_target" },
      });
    }

    const same = await refresh(probe, resource);
    expect(same.status).toBe(200);

    const { access_token: refreshed } = z
      .looseObject({ access_token: z.string() })
      .parse(await same.json());

    expect(await status(await get("/probe/whoami", refreshed))).toBe(200);
  });

  it("issues it only the module's scopes", async () => {
    const token = await mcpAccessToken(cookie, {
      scope:
        "probe.read probe.write people.read admin.workspace offline_access",
      resource,
    });

    expect(token.scope).toBe("probe.read probe.write offline_access");

    const own = await get("/probe/whoami", token.accessToken);
    expect(whoami.parse(await own.json()).scopes).toEqual([
      "probe.read",
      "probe.write",
    ]);

    // Nothing the probe doesn't define rides along on a refresh either.
    const refreshed = await refresh(token, resource);
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({
      scope: "probe.read probe.write offline_access",
    });
  });
});
