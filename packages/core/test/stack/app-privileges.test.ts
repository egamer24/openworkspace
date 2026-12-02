import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";
import { pkcePair } from "../../testing/mcp-oauth.ts";
import type { createOidcClientSchema } from "../../worker/admin/schemas.ts";

useFreshWorkspace();

const origin = "http://example.test";
const redirectUri = "https://rp.example.test/callback";
let adminCookie = "";
let appManagerCookie = "";

function call(
  cookie: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const headers = new Headers({ cookie, origin });

  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
  }

  return worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );
}

/** An OIDC client as the admin API takes it. */
type ClientInput = z.input<typeof createOidcClientSchema>;

/** The session cookie a sign-in sets, as a Cookie header sends it back. */
const sessionCookie = (response: Response) =>
  required(
    response.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );

function clientInput(overrides: Partial<ClientInput> = {}) {
  return {
    name: "Wiki",
    clientType: "public",
    accessTeams: [{ teamId: "team_everyone", sentAs: null }],
    redirectUris: [redirectUri],
    postLogoutRedirectUris: [],
    allowedOrigins: [],
    allowedScopes: ["openid", "profile"],
    trusted: false,
    enabled: true,
    ...overrides,
  };
}

const createdClient = z.object({ clientId: z.string() });

async function createClient(
  cookie: string,
  overrides: Partial<ClientInput> = {}
) {
  const response = await call(cookie, "/api/admin/oidc-clients", {
    method: "POST",
    json: clientInput(overrides),
  });

  if (response.status !== 201) {
    await response.body?.cancel();

    return { status: response.status, clientId: "" };
  }

  return {
    status: response.status,
    clientId: createdClient.parse(await response.json()).clientId,
  };
}

function authorizeUrl(
  clientId: string,
  scope: string,
  extra: Record<string, string> = {}
) {
  const url = new URL(`${origin}/oauth/authorize`);

  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
    scope,
    state: "s",
    ...extra,
  })) {
    url.searchParams.set(key, value);
  }

  return url;
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = sessionCookie(bootstrap);

  const invited = await call(adminCookie, "/api/admin/invitations", {
    method: "POST",
    json: { name: "App manager", email: "apps@example.test" },
  });

  const { accessLink } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(await invited.json());

  await env.DB.prepare(
    "UPDATE users SET status = 'active', permissions = '[\"manage_apps\"]' WHERE id = ?"
  )
    .bind(accessLink.userId)
    .run();

  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: accessLink.userId }),
    })
  );

  appManagerCookie = sessionCookie(login);
});

describe("what an app manager may give an app", () => {
  it("leaves skipping consent and workspace access to administrators", async () => {
    expect(
      (await createClient(appManagerCookie, { trusted: true })).status
    ).toBe(403);
    expect(
      (
        await createClient(appManagerCookie, {
          allowedScopes: ["openid", "people.read"],
        })
      ).status
    ).toBe(403);
    const plain = await createClient(appManagerCookie);
    expect(plain.status).toBe(201);

    // Both are refused, so neither changes the client the other edits.
    await Promise.all(
      [
        { trusted: true },
        { allowedScopes: ["openid", "profile", "people.read"] },
      ].map(async (change) => {
        const response = await call(
          appManagerCookie,
          `/api/admin/oidc-clients/${plain.clientId}`,
          {
            method: "PATCH",
            json: clientInput(change),
          }
        );

        expect(response.status).toBe(403);
        await response.body?.cancel();
      })
    );

    // What an administrator gave the app may stay when an app manager edits the rest.
    const trusted = await createClient(adminCookie, {
      trusted: true,
      allowedScopes: ["openid", "profile", "people.read"],
    });

    expect(trusted.status).toBe(201);

    const renamed = await call(
      appManagerCookie,
      `/api/admin/oidc-clients/${trusted.clientId}`,
      {
        method: "PATCH",
        json: clientInput({
          name: "Renamed",
          trusted: true,
          allowedScopes: ["openid", "profile", "people.read"],
        }),
      }
    );

    expect(renamed.status).toBe(200);
    await renamed.body?.cancel();

    // Where it sends people, and its secret, are administrators' to change:
    // otherwise an app manager could take what an administrator approves.
    const redirected = await call(
      appManagerCookie,
      `/api/admin/oidc-clients/${trusted.clientId}`,
      {
        method: "PATCH",
        json: clientInput({
          name: "Renamed",
          trusted: true,
          allowedScopes: ["openid", "profile", "people.read"],
          redirectUris: ["https://elsewhere.example/callback"],
        }),
      }
    );

    expect(redirected.status).toBe(403);
    await redirected.body?.cancel();

    const rotated = await call(
      appManagerCookie,
      `/api/admin/oidc-clients/${trusted.clientId}/rotate-secret`,
      { method: "POST" }
    );

    expect(rotated.status).toBe(403);
    await rotated.body?.cancel();
  });
});

describe("consent for workspace access", () => {
  it("is always asked, even for a trusted app and with prompt=none", async () => {
    const { clientId, status } = await createClient(adminCookie, {
      name: "Trusted mail app",
      trusted: true,
      allowedScopes: ["openid", "profile", "people.read"],
    });

    expect(status).toBe(201);

    // Identity alone skips consent for a trusted app.
    const identity = await worker.fetch(
      new Request(authorizeUrl(clientId, "openid profile"), {
        headers: { cookie: adminCookie },
      })
    );

    expect(
      new URL(
        required(identity.headers.get("location"), "authorize redirects")
      ).searchParams.get("code")
    ).toBeTruthy();

    const mail = await worker.fetch(
      new Request(authorizeUrl(clientId, "openid people.read"), {
        headers: { cookie: adminCookie },
      })
    );

    expect(mail.headers.get("location")).toMatch(/^\/oidc\/consent\//u);

    const silent = await worker.fetch(
      new Request(
        authorizeUrl(clientId, "openid people.read", { prompt: "none" }),
        { headers: { cookie: adminCookie } }
      )
    );

    expect(
      new URL(
        required(silent.headers.get("location"), "authorize redirects")
      ).searchParams.get("error")
    ).toBe("consent_required");

    // A remembered approval does not cover workspace access either.
    const consent = required(
      mail.headers.get("location")?.split("/").at(-1),
      "authorize redirects to a consent page"
    );

    const approved = await call(adminCookie, `/api/oidc/consent/${consent}`, {
      method: "POST",
      json: { approved: true, scopes: ["openid", "people.read"] },
    });

    expect(approved.status).toBe(200);
    await approved.body?.cancel();

    const again = await worker.fetch(
      new Request(authorizeUrl(clientId, "openid people.read"), {
        headers: { cookie: adminCookie },
      })
    );

    expect(again.headers.get("location")).toMatch(/^\/oidc\/consent\//u);
  });
});

describe("an administrator's app with workspace scopes", () => {
  it("gets a token the account API takes without naming a resource", async () => {
    const { clientId } = await createClient(adminCookie, {
      name: "Directory app",
      allowedScopes: ["openid", "people.read"],
    });

    const pkce = await pkcePair();

    const authorize = await worker.fetch(
      new Request(
        authorizeUrl(clientId, "openid people.read", {
          code_challenge: pkce.challenge,
        }),
        { headers: { cookie: adminCookie } }
      )
    );

    const consent = required(
      authorize.headers.get("location")?.split("/").at(-1),
      "authorize redirects to a consent page"
    );

    const approved = await call(adminCookie, `/api/oidc/consent/${consent}`, {
      method: "POST",
      json: { approved: true, scopes: ["openid", "people.read"] },
    });

    const code = new URL(
      z.object({ redirectTo: z.string() }).parse(await approved.json())
        .redirectTo
    ).searchParams.get("code");

    const token = await worker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: required(code, "approving redirects with a code"),
          redirect_uri: redirectUri,
          code_verifier: pkce.verifier,
          client_id: clientId,
        }),
      })
    );

    expect(token.status).toBe(200);

    const { access_token: accessToken } = z
      .object({ access_token: z.string() })
      .parse(await token.json());

    const state = await worker.fetch(
      new Request(`${origin}/api/admin/state`, {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    );

    expect(state.status).toBe(200);
    await state.body?.cancel();
  });
});

describe("approving consent that can no longer be given", () => {
  it("sends the person back to the app with an OAuth error", async () => {
    const { clientId } = await createClient(adminCookie, {
      name: "Revoked meanwhile",
      allowedScopes: ["openid", "people.read"],
    });

    const authorize = await worker.fetch(
      new Request(authorizeUrl(clientId, "openid people.read"), {
        headers: { cookie: adminCookie },
      })
    );

    const consent = required(
      authorize.headers.get("location")?.split("/").at(-1),
      "authorize redirects to a consent page"
    );

    // The person loses the app between the consent screen and Approve.
    await env.DB.prepare(
      "DELETE FROM oidc_client_access_teams WHERE client_id = ?"
    )
      .bind(clientId)
      .run();

    const approved = await call(adminCookie, `/api/oidc/consent/${consent}`, {
      method: "POST",
      json: { approved: true, scopes: ["openid", "people.read"] },
    });

    expect(approved.status).toBe(200);

    const back = new URL(
      z.object({ redirectTo: z.string() }).parse(await approved.json())
        .redirectTo
    );

    expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("s");
    expect(back.searchParams.get("code")).toBeNull();
  });
});

describe("denying consent for an app that was changed meanwhile", () => {
  it("sends no one to a redirect the app no longer has", async () => {
    for (const change of [
      "UPDATE oidc_clients SET enabled = 0 WHERE id = ?",
      `UPDATE oidc_clients SET redirect_uris = '["https://elsewhere.example/cb"]' WHERE id = ?`,
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one app per change
      const { clientId } = await createClient(adminCookie, {
        name: "Changed meanwhile",
        allowedScopes: ["openid", "people.read"],
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const authorize = await worker.fetch(
        new Request(authorizeUrl(clientId, "openid people.read"), {
          headers: { cookie: adminCookie },
        })
      );

      const consent = required(
        authorize.headers.get("location")?.split("/").at(-1),
        "authorize redirects to a consent page"
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await env.DB.prepare(change).bind(clientId).run();

      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      const denied = await call(adminCookie, `/api/oidc/consent/${consent}`, {
        method: "POST",
        json: { approved: false },
      });

      expect(denied.status, change).toBe(400);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      expect(await denied.json()).toMatchObject({ ok: false });
    }
  });
});

describe("SCIM tokens", () => {
  it("are only sent to the server they were entered for", async () => {
    const { clientId } = await createClient(adminCookie, {
      name: "Provisioned app",
    });

    internet.handle((request) => {
      if (!request.target.hostname.endsWith(".example.net")) return undefined;

      if (request.headers.get("authorization") === "Bearer mistyped") {
        return new Response(null, { status: 401 });
      }

      return Response.json({ Resources: [], totalResults: 0 });
    });

    const saved = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning`,
      {
        method: "PUT",
        json: {
          enabled: false,
          baseUrl: "https://scim.example.net/scim/v2",
          token: "saved-secret",
        },
      }
    );

    expect(saved.status).toBe(200);
    await saved.body?.cancel();

    // The same server may keep the saved token.
    const samePlace = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning`,
      {
        method: "PUT",
        json: { enabled: false, baseUrl: "https://scim.example.net/v2" },
      }
    );

    expect(samePlace.status).toBe(200);
    await samePlace.body?.cancel();

    // Another server needs its own, for saving and for testing alike.
    const moved = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning`,
      {
        method: "PUT",
        json: {
          enabled: false,
          baseUrl: "https://attacker.example.net/scim/v2",
        },
      }
    );

    expect(moved.status).toBe(400);
    await moved.body?.cancel();

    const probe = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning/test`,
      {
        method: "POST",
        json: { baseUrl: "https://attacker.example.net/scim/v2" },
      }
    );

    expect(probe.status).toBe(400);
    await probe.body?.cancel();
    expect(
      internet.requests.some((request) =>
        request.headers.get("authorization")?.includes("saved-secret")
      )
    ).toBe(false);

    // Reject a mistyped replacement before it can displace the working token.
    const rejected = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning`,
      {
        method: "PUT",
        json: {
          enabled: true,
          baseUrl: "https://scim.example.net/v2",
          token: "mistyped",
        },
      }
    );

    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: { message: expect.stringContaining("401") },
    });

    const stored = await env.DB.prepare(
      "SELECT base_url, token FROM scim_connections"
    ).first();

    expect(stored).toEqual({
      base_url: "https://scim.example.net/v2",
      token: "saved-secret",
    });

    const replaced = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning`,
      {
        method: "PUT",
        json: {
          enabled: false,
          baseUrl: "https://other.example.net/scim/v2",
          token: "new-secret",
        },
      }
    );

    expect(replaced.status).toBe(200);
    await replaced.body?.cancel();
    expect(
      internet.requests.map((request) => [
        new URL(request.url).host,
        request.headers.get("authorization"),
      ])
    ).toEqual([
      ["scim.example.net", "Bearer mistyped"],
      ["other.example.net", "Bearer new-secret"],
    ]);
    internet.clearRequests();
    expect(
      await env.DB.prepare(
        "SELECT base_url, token FROM scim_connections"
      ).first()
    ).toEqual({
      base_url: "https://other.example.net/scim/v2",
      token: "new-secret",
    });

    // The saved token is used against its own server.
    const test = await call(
      adminCookie,
      `/api/admin/oidc-clients/${clientId}/provisioning/test`,
      {
        method: "POST",
        json: { baseUrl: "https://other.example.net/scim/v2" },
      }
    );

    expect(test.status).toBe(200);
    await test.body?.cancel();
    expect(
      internet.requests.map((request) => [
        new URL(request.url).host,
        request.headers.get("authorization"),
      ])
    ).toEqual([["other.example.net", "Bearer new-secret"]]);
  });
});
