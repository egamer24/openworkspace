import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import {
  approveConsent,
  MCP_TEST_REDIRECT,
  pkcePair,
  registerMcpClient,
} from "../../testing/mcp-oauth.ts";

useFreshWorkspace();

const origin = "http://example.test";
const redirectUri = "https://rp.example.test/callback";
let cookie = "";
let clientId = "";

/** The refresh token the first approval's tokens last rotated to. */
let refreshToken = "";

const consentView = z.object({
  request: z.object({
    scopes: z.array(
      z.object({
        id: z.string(),
        required: z.boolean(),
        allowed: z.boolean(),
        isNew: z.boolean(),
      })
    ),
  }),
});

const tokenResponse = z.object({
  access_token: z.string(),
  scope: z.string(),
  refresh_token: z.string().optional(),
});

/** Starts an authorization; the consent request's id, or the code it skipped to. */
async function authorize(
  scope: string,
  options: { prompt?: string; client?: string; redirect?: string } = {}
) {
  const pkce = await pkcePair();
  const url = new URL(`${origin}/oauth/authorize`);

  url.search = new URLSearchParams({
    response_type: "code",
    client_id: options.client ?? clientId,
    redirect_uri: options.redirect ?? redirectUri,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    scope,
    state: "s",
  }).toString();

  if (options.prompt) url.searchParams.set("prompt", options.prompt);

  const location = required(
    (
      await worker.fetch(
        new Request(url, { headers: { cookie }, redirect: "manual" })
      )
    ).headers.get("location"),
    "authorize redirects"
  );

  return {
    pkce,
    consent: location.match(/^\/oidc\/consent\/([^/?#]+)$/u)?.[1] ?? null,
    callback: location.startsWith("/") ? null : new URL(location),
  };
}

/** What the consent screen starts with: each scope's id → allowed, and those new. */
async function shown(requestId: string) {
  const view = await worker.fetch(
    new Request(`${origin}/api/oidc/consent/${requestId}`, {
      headers: { cookie },
    })
  );

  const { scopes } = consentView.parse(await view.json()).request;

  return {
    allowed: Object.fromEntries(
      scopes.map((scope) => [scope.id, scope.allowed])
    ),
    isNew: scopes.filter((scope) => scope.isNew).map((scope) => scope.id),
    required: scopes.filter((scope) => scope.required).map((scope) => scope.id),
  };
}

async function allow(requestId: string, scopes: string[]) {
  const approved = await approveConsent(cookie, requestId, { scopes });

  expect(approved.status).toBe(200);

  return new URL(
    z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo
  );
}

async function token(body: Record<string, string>) {
  const response = await worker.fetch(
    new Request(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, ...body }),
    })
  );

  expect(response.status).toBe(200);

  return tokenResponse.parse(await response.json());
}

/**
 * Whether an access token still reads userinfo, and what a refresh token
 * rotates to: null when it no longer refreshes.
 */
async function stillValid(tokens: { refresh: string; access: string }) {
  const [refreshed, userinfo] = await Promise.all([
    worker.fetch(
      new Request(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: tokens.refresh,
        }),
      })
    ),
    worker.fetch(
      new Request(`${origin}/oauth/userinfo`, {
        headers: { authorization: `Bearer ${tokens.access}` },
      })
    ),
  ]);

  await userinfo.body?.cancel();

  return {
    access: userinfo.status === 200,
    refresh:
      refreshed.status === 200
        ? (tokenResponse.parse(await refreshed.json()).refresh_token ?? null)
        : null,
  };
}

const exchange = (callback: URL, verifier: string) =>
  token({
    grant_type: "authorization_code",
    code: required(callback.searchParams.get("code"), "a code"),
    redirect_uri: redirectUri,
    code_verifier: verifier,
  });

const sorted = (scope: string) => scope.split(" ").toSorted();

async function grant(client = clientId) {
  const row = required(
    await env.DB.prepare(
      "SELECT scopes, declined_scopes FROM oidc_grants WHERE client_id = ?"
    )
      .bind(client)
      .first<{ scopes: string; declined_scopes: string }>(),
    "a grant"
  );

  return {
    scopes: z.array(z.string()).parse(JSON.parse(row.scopes)).toSorted(),
    declined: z
      .array(z.string())
      .parse(JSON.parse(row.declined_scopes))
      .toSorted(),
  };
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
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );

  const created = await worker.fetch(
    new Request(`${origin}/api/admin/oidc-clients`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Wiki",
        clientType: "public",
        accessTeams: [{ teamId: "team_everyone", sentAs: null }],
        redirectUris: [redirectUri],
        postLogoutRedirectUris: [],
        allowedOrigins: [],
        allowedScopes: [
          "openid",
          "profile",
          "email",
          "groups",
          "offline_access",
          "people.read",
          "admin.teams",
        ],
        trusted: false,
        enabled: true,
      }),
    })
  );

  expect(created.status).toBe(201);
  clientId = z
    .object({ clientId: z.string() })
    .parse(await created.json()).clientId;
});

describe("choosing what an app gets", () => {
  it("grants only what the person allows, through refreshes too", async () => {
    const { consent, pkce } = await authorize(
      "openid profile email offline_access people.read admin.teams"
    );

    const requestId = required(consent, "consent is asked");

    // Everything starts allowed but administration; openid is no choice.
    expect(await shown(requestId)).toEqual({
      allowed: {
        openid: true,
        profile: true,
        email: true,
        offline_access: true,
        "people.read": true,
        "admin.teams": false,
      },
      isNew: [],
      required: ["openid"],
    });

    const tokens = await exchange(
      await allow(requestId, ["profile", "offline_access", "people.read"]),
      pkce.verifier
    );

    expect(sorted(tokens.scope)).toEqual([
      "offline_access",
      "openid",
      "people.read",
      "profile",
    ]);

    const refreshed = await token({
      grant_type: "refresh_token",
      refresh_token: required(tokens.refresh_token, "offline_access refreshes"),
    });

    expect(sorted(refreshed.scope)).toEqual(sorted(tokens.scope));
    refreshToken = required(refreshed.refresh_token, "refreshing rotates");
    expect(await grant()).toEqual({
      scopes: ["offline_access", "openid", "people.read", "profile"],
      declined: ["admin.teams", "email"],
    });
  });

  it("refuses, before using the request, an answer the screen cannot give", async () => {
    const { consent } = await authorize("openid groups offline_access");
    const requestId = required(consent, "consent is asked");

    for (const scopes of [
      // Not asked for.
      ["groups", "people.read"],
      // Nothing besides signing in and staying connected.
      ["openid", "offline_access"],
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one answer at a time
      const refused = await approveConsent(cookie, requestId, { scopes });

      expect(refused.status, scopes.join(" ")).toBe(400);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      expect(await refused.json()).toMatchObject({
        error: { code: "invalid_scope" },
      });
    }

    // The request is still there to deny.
    const denied = await worker.fetch(
      new Request(`${origin}/api/oidc/consent/${requestId}`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ approved: false }),
      })
    );

    expect(denied.status).toBe(200);
    await denied.body?.cancel();
  });

  it("asks again only for what was never answered, as answered before", async () => {
    // Profile was allowed and email declined: answered, so no screen, and no email.
    const skipped = await authorize("openid profile email");
    const callback = required(skipped.callback, "consent is skipped");
    const tokens = await exchange(callback, skipped.pkce.verifier);

    expect(sorted(tokens.scope)).toEqual(["openid", "profile"]);

    // Asked to, the screen shows the earlier answers.
    const forced = await authorize("openid profile email", {
      prompt: "consent",
    });

    const forcedId = required(forced.consent, "prompt=consent asks");

    expect((await shown(forcedId)).allowed).toEqual({
      openid: true,
      profile: true,
      email: false,
    });

    // Allowing more keeps the tokens the app has.
    await allow(forcedId, ["profile", "email"]);

    const kept = await stillValid({
      refresh: refreshToken,
      access: tokens.access_token,
    });

    expect(kept.access).toBe(true);

    const held = {
      refresh: required(kept.refresh, "the refresh token still works"),
      access: tokens.access_token,
    };

    // A scope never asked before is asked, and marked new.
    const silent = await authorize("openid profile email groups", {
      prompt: "none",
    });

    expect(silent.callback?.searchParams.get("error")).toBe("consent_required");

    const widened = await authorize("openid profile email groups");
    const requestId = required(widened.consent, "a new scope asks");

    expect(await shown(requestId)).toMatchObject({
      allowed: { openid: true, profile: true, email: true, groups: true },
      isNew: ["groups"],
    });

    // Taking profile back ends the app's tokens; the answer moves the scope
    // from granted to declined.
    await allow(requestId, ["email"]);
    expect(await stillValid(held)).toEqual({ refresh: null, access: false });
    expect(await grant()).toEqual({
      scopes: ["email", "offline_access", "openid", "people.read"],
      declined: ["admin.teams", "groups", "profile"],
    });
  });

  it("shows a connected app with what was allowed only", async () => {
    const { client_id: mcpClient } = await registerMcpClient("Agent");

    const { consent } = await authorize(
      "people.read admin.teams offline_access",
      {
        client: mcpClient,
        redirect: MCP_TEST_REDIRECT,
      }
    );

    const approved = await approveConsent(
      cookie,
      required(consent, "consent is asked"),
      { scopes: ["people.read"] }
    );

    expect(approved.status).toBe(200);
    await approved.body?.cancel();

    const apps = z
      .object({
        apps: z.array(
          z.object({
            clientId: z.string(),
            scopes: z.array(z.object({ id: z.string() })),
          })
        ),
      })
      .parse(
        await (
          await worker.fetch(
            new Request(`${origin}/api/auth/connected-apps`, {
              headers: { cookie },
            })
          )
        ).json()
      );

    expect(
      apps.apps
        .find((app) => app.clientId === mcpClient)
        ?.scopes.map((scope) => scope.id)
    ).toEqual(["people.read"]);
  });
});
