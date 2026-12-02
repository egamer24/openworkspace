import { beforeAll, describe, expect, it } from "bun:test";

import { decodeJwt } from "jose";
import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";
import {
  mcpAccessToken,
  MCP_TEST_ORIGIN,
  MCP_TEST_REDIRECT,
  pkcePair,
} from "../../testing/mcp-oauth.ts";

/**
 * What real clients send that a stricter server refused: ChatGPT's and
 * Gemini CLI's scopes, Cursor's registration, a browser's preflights.
 */

useFreshWorkspace();

let cookie = "";

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${MCP_TEST_ORIGIN}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Ada Lovelace", email: "ada@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );
});

/** An RFC 7591 registration body, as a client sends it. */
type Registration = {
  client_name?: string;
  redirect_uris: string[];
  scope?: string;
  grant_types?: string[];
  response_types?: string[];
  token_endpoint_auth_method?: string;
};

const register = (body: Registration) =>
  worker.fetch(
    new Request(`${MCP_TEST_ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );

/** Where an authorization request goes: the consent screen, back to the app, or an error. */
async function authorizeTo(params: Record<string, string>) {
  const authorize = new URL(`${MCP_TEST_ORIGIN}/oauth/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    code_challenge: (await pkcePair()).challenge,
    code_challenge_method: "S256",
    ...params,
  }).toString();

  const response = await worker.fetch(
    new Request(authorize, { headers: { cookie }, redirect: "manual" })
  );

  expect(response.status, await response.clone().text()).toBe(302);

  return required(response.headers.get("location"), "authorize redirects");
}

/** A refresh grant: its status, and the tokens it gave if any. */
async function refreshWith(clientId: string, refreshToken: string) {
  const response = await worker.fetch(
    new Request(`${MCP_TEST_ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }),
    })
  );

  const tokens = z
    .object({
      access_token: z.string().optional(),
      refresh_token: z.string().optional(),
      error: z.string().optional(),
    })
    .parse(await response.json());

  return {
    status: response.status,
    error: tokens.error,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
  };
}

/** Whether the MCP server still takes an access token. */
async function mcpTakes(accessToken: string) {
  const response = await worker.fetch(
    new Request(`${MCP_TEST_ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    })
  );

  await response.body?.cancel();

  return response.status !== 401;
}

describe("OIDC with real clients", () => {
  it("gives an MCP client asking for every listed scope who the person is", async () => {
    const clientId = "https://chat.example/oauth/client.json";
    internet.handle((request) =>
      request.target.hostname === "chat.example"
        ? Response.json({
            client_id: clientId,
            client_name: "Chat",
            redirect_uris: [MCP_TEST_REDIRECT],
          })
        : undefined
    );

    // Gemini CLI asks for all of scopes_supported; groups is left out.
    const signedIn = await mcpAccessToken(cookie, {
      clientId,
      scope: "openid email profile groups people.read offline_access",
    });

    expect(signedIn.scope.split(" ").sort()).toEqual([
      "email",
      "offline_access",
      "openid",
      "people.read",
      "profile",
    ]);

    const claims = {
      name: "Ada Lovelace",
      given_name: "Ada",
      family_name: "Lovelace",
      email: "ada@example.test",
      email_verified: true,
      preferred_username: "ada@example.test",
    };

    expect(
      decodeJwt(required(signedIn.idToken, "openid gives an ID token"))
    ).toMatchObject(claims);

    const userinfo = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${signedIn.accessToken}` },
      })
    );

    expect(userinfo.status).toBe(200);
    expect(await userinfo.json()).toMatchObject(claims);
  });

  it("registers Cursor as it registers itself, at its own scheme", async () => {
    const response = await register({
      client_name: "Cursor",
      redirect_uris: [
        "cursor://anysphere.cursor-mcp/oauth/callback",
        "https://www.cursor.com/agents/mcp/oauth/callback",
        "http://localhost:8787/callback",
      ],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });

    expect(response.status, await response.clone().text()).toBe(201);

    const { client_id } = z
      .object({ client_id: z.string() })
      .parse(await response.json());

    expect(
      await authorizeTo({
        client_id,
        redirect_uri: "cursor://anysphere.cursor-mcp/oauth/callback",
      })
    ).toContain("/oidc/consent/");
  });

  it("answers a registration with what it registered, not what it asked", async () => {
    const response = await register({
      client_name: "Claude",
      redirect_uris: [MCP_TEST_REDIRECT],
      scope: "claudeai",
      grant_types: [
        "authorization_code",
        "refresh_token",
        "client_credentials",
      ],
      token_endpoint_auth_method: "client_secret_basic",
    });

    expect(response.status, await response.clone().text()).toBe(201);
    expect(await response.json()).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      scope: "offline_access",
    });

    // A client naming only authorization_code is told it gets refresh too.
    const narrow = await register({
      redirect_uris: [MCP_TEST_REDIRECT],
      grant_types: ["authorization_code"],
    });

    expect(await narrow.json()).toMatchObject({
      grant_types: ["authorization_code", "refresh_token"],
    });

    // Without authorization_code there is nothing it could do here.
    expect(
      (
        await register({
          redirect_uris: [MCP_TEST_REDIRECT],
          grant_types: ["client_credentials"],
        })
      ).status
    ).toBe(400);
  });

  it("lets a browser-based client read metadata, register and get tokens", async () => {
    const origin = "https://inspector.example";

    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server",
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one path at a time
      const preflight = await worker.fetch(
        new Request(`${MCP_TEST_ORIGIN}${path}`, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "GET",
            "access-control-request-headers": "mcp-protocol-version",
          },
        })
      );

      expect(preflight.status, path).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
      expect(preflight.headers.get("access-control-allow-headers")).toContain(
        "mcp-protocol-version"
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const metadata = await worker.fetch(
        new Request(`${MCP_TEST_ORIGIN}${path}`, { headers: { origin } })
      );

      expect(metadata.headers.get("access-control-allow-origin"), path).toBe(
        "*"
      );
    }

    for (const path of ["/oauth/register", "/oauth/token"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one path at a time
      const preflight = await worker.fetch(
        new Request(`${MCP_TEST_ORIGIN}${path}`, {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": "content-type",
          },
        })
      );

      expect(preflight.status, path).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    }

    const registered = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [MCP_TEST_REDIRECT] }),
      })
    );

    expect(registered.headers.get("access-control-allow-origin")).toBe("*");

    const { client_id } = z
      .object({ client_id: z.string() })
      .parse(await registered.json());

    // A refused token request from the page is still readable by it.
    const token = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: "nothing",
          client_id,
        }),
      })
    );

    expect(token.status).toBe(400);
    expect(token.headers.get("access-control-allow-origin")).toBe("*");

    // So is one refused before the client is known: why, not just a CORS error.
    const unknown = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/oauth/token`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: "nothing",
          client_id: "nobody",
        }),
      })
    );

    expect(unknown.status).toBe(401);
    expect(unknown.headers.get("access-control-allow-origin")).toBe("*");
    expect(
      z.object({ error: z.string() }).parse(await unknown.json()).error
    ).toBe("invalid_client");
  });

  it("signs in a relying party that asks to select an account", async () => {
    const registered = await register({ redirect_uris: [MCP_TEST_REDIRECT] });

    const { client_id } = z
      .object({ client_id: z.string() })
      .parse(await registered.json());

    expect(
      await authorizeTo({
        client_id,
        redirect_uri: MCP_TEST_REDIRECT,
        prompt: "select_account",
      })
    ).toContain("/oidc/consent/");
  });

  it("refreshes for several requests sending one refresh token at once", async () => {
    const signedIn = await mcpAccessToken(cookie, {
      scope: "people.read offline_access",
    });

    const refreshToken = required(
      signedIn.refreshToken,
      "offline_access gives a refresh token"
    );

    const refreshes = await Promise.all(
      [1, 2, 3].map(() =>
        worker.fetch(
          new Request(`${MCP_TEST_ORIGIN}/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
              client_id: signedIn.clientId,
            }),
          })
        )
      )
    );

    expect(refreshes.map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
  });

  it("redeems a token again within the grace while its replacement is unused", async () => {
    const signedIn = await mcpAccessToken(cookie, {
      scope: "people.read offline_access",
    });

    const refresh = (refreshToken: string) =>
      refreshWith(signedIn.clientId, refreshToken);

    const token = required(signedIn.refreshToken, "a refresh token");

    // Retried one after another, as requests that all got 401 at once do.
    for (const attempt of [1, 2, 3]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after another, as retries come
      expect((await refresh(token)).status, `attempt ${attempt}`).toBe(200);
    }
  });

  it("keeps both pairs a refresh repeated within the grace gives", async () => {
    const signedIn = await mcpAccessToken(cookie, {
      scope: "people.read offline_access",
    });

    const refresh = (refreshToken: string) =>
      refreshWith(signedIn.clientId, refreshToken);

    const shared = required(signedIn.refreshToken, "a refresh token");
    const first = await refresh(shared);
    const second = await refresh(shared);
    expect([first.status, second.status]).toEqual([200, 200]);

    // Each process goes on with its own pair.
    const firstNext = await refresh(required(first.refreshToken, "first"));
    const secondNext = await refresh(required(second.refreshToken, "second"));
    expect([firstNext.status, secondNext.status]).toEqual([200, 200]);
    expect(await mcpTakes(required(firstNext.accessToken, "first's"))).toBe(
      true
    );
    expect(await mcpTakes(required(secondNext.accessToken, "second's"))).toBe(
      true
    );
  });

  it("lets a browser-based client call MCP with its token", async () => {
    const origin = "https://inspector.example";

    const preflight = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/mcp`, {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "POST",
          "access-control-request-headers":
            "authorization, content-type, mcp-protocol-version, mcp-method",
        },
      })
    );

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "authorization"
    );

    // Signed out, the page can still read where to sign in.
    const challenge = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/mcp`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: "{}",
      })
    );

    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("access-control-allow-origin")).toBe("*");
    expect(challenge.headers.get("access-control-expose-headers")).toContain(
      "www-authenticate"
    );

    const { accessToken } = await mcpAccessToken(cookie, {
      scope: "people.read",
    });

    const listed = await worker.fetch(
      new Request(`${MCP_TEST_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          origin,
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": {
                name: "inspector",
                version: "1.0.0",
              },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      })
    );

    expect(listed.status).toBe(200);
    expect(listed.headers.get("access-control-allow-origin")).toBe("*");
    await listed.body?.cancel();
  });

  it("serves MCP at /mcp/ as at /mcp", async () => {
    for (const path of ["/mcp", "/mcp/"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one path at a time
      const response = await worker.fetch(
        new Request(`${MCP_TEST_ORIGIN}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      );

      expect(response.status, path).toBe(401);
      expect(response.headers.get("www-authenticate"), path).toContain(
        "resource_metadata"
      );
    }
  });
});
