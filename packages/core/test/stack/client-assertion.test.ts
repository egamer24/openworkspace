import { beforeAll, describe, expect, it } from "bun:test";

import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { JWTHeaderParameters } from "jose";
import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";
import {
  mcpAccessToken,
  MCP_TEST_ORIGIN,
  MCP_TEST_REDIRECT,
} from "../../testing/mcp-oauth.ts";

/**
 * An app that signs in with a signed JWT instead of nothing
 * (`private_key_jwt`, RFC 7523), named by its metadata document as ChatGPT
 * is: https://chatgpt.com/oauth/client.json.
 */

useFreshWorkspace();

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const TOKEN_ENDPOINT = `${MCP_TEST_ORIGIN}/oauth/token`;
const clientId = "https://signed.example/oauth/client.json";

const keys = await generateKeyPair("RS256", { extractable: true });
const otherKeys = await generateKeyPair("RS256", { extractable: true });

let cookie = "";

const oauthError = z.object({ error: z.string() });

const tokens = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
});

/** ChatGPT's document, with this test's host and redirect. */
function serveClient(
  host = "signed.example",
  jwks: () => Promise<object[]> = async () => [
    {
      ...(await exportJWK(keys.publicKey)),
      kid: "k1",
      alg: "RS256",
      use: "sig",
    },
  ]
) {
  const documentUrl = `https://${host}/oauth/client.json`;
  const jwksUrl = `https://${host}/oauth/jwks.json`;

  internet.handle(async (request) => {
    if (request.target.hostname !== host) return undefined;

    if (request.url === documentUrl) {
      return Response.json({
        client_id: documentUrl,
        client_uri: `https://${host}/`,
        redirect_uris: [MCP_TEST_REDIRECT],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
        grant_types: [
          "authorization_code",
          "refresh_token",
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        ],
        response_types: ["code"],
        client_name: "Signed Agent",
        logo_uri: "https://signed.example/logo.png",
        token_endpoint_auth_signing_alg: "RS256",
        jwks_uri: jwksUrl,
      });
    }

    if (request.url === jwksUrl) return Response.json({ keys: await jwks() });

    return new Response(null, { status: 404 });
  });
}

/** A client assertion, valid unless an option says otherwise. */
function assertion(
  options: {
    key?: CryptoKey;
    kid?: string;
    audience?: string;
    expiresAt?: number | string;
    jti?: string;
    /** The client it is for; the main test client unless named. */
    client?: string;
  } = {}
) {
  const issuer = options.client ?? clientId;
  const header: JWTHeaderParameters = { alg: "RS256" };

  // An empty kid: the header names no key.
  if (options.kid !== "") header.kid = options.kid ?? "k1";

  return new SignJWT({})
    .setProtectedHeader(header)
    .setIssuer(issuer)
    .setSubject(issuer)
    .setAudience(options.audience ?? TOKEN_ENDPOINT)
    .setJti(options.jti ?? crypto.randomUUID())
    .setIssuedAt()
    .setExpirationTime(options.expiresAt ?? "2m")
    .sign(options.key ?? keys.privateKey);
}

function refresh(
  refreshToken: string,
  auth: Record<string, string>,
  client = clientId
) {
  return worker.fetch(
    new Request(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: client,
        ...auth,
      }),
    })
  );
}

const signed = async (jwt: Promise<string> | string) => ({
  client_assertion_type: ASSERTION_TYPE,
  client_assertion: await jwt,
});

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${MCP_TEST_ORIGIN}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Signed Admin", email: "jwt@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );
});

describe("apps that sign in with a client assertion", () => {
  it("sign in and refresh with an assertion signed by a key their document names", async () => {
    serveClient();

    const signedIn = await mcpAccessToken(cookie, {
      clientId,
      clientAuth: () => signed(assertion()),
    });

    const refreshed = await refresh(
      required(signedIn.refreshToken, "a refresh token"),
      await signed(assertion())
    );

    const answer = await refreshed.text();

    expect(refreshed.status, answer).toBe(200);
    expect(tokens.parse(JSON.parse(answer)).access_token).not.toBe(
      signedIn.accessToken
    );
  });

  it("reads a public app's document without the fields only signing apps use", async () => {
    const host = "public.example";
    const documentUrl = `https://${host}/oauth/client.json`;

    internet.handle((request) =>
      request.url === documentUrl
        ? Response.json({
            client_id: documentUrl,
            client_name: "Public Agent",
            redirect_uris: [MCP_TEST_REDIRECT],
            token_endpoint_auth_method: "none",
            token_endpoint_auth_signing_alg: "EdDSA",
            jwks_uri: `https://${host}:8443/`,
            jwks: { keys: [] },
          })
        : undefined
    );

    const signedIn = await mcpAccessToken(cookie, { clientId: documentUrl });

    expect(signedIn.accessToken).toBeString();
  });

  it("refuses a missing, forged, misaddressed, expired, long-lived or replayed assertion", async () => {
    serveClient();

    let refreshToken = required(
      (
        await mcpAccessToken(cookie, {
          clientId,
          clientAuth: () => signed(assertion()),
        })
      ).refreshToken,
      "a refresh token"
    );

    const refused = async (auth: Record<string, string>) => {
      const response = await refresh(refreshToken, auth);

      expect(response.status).toBe(401);
      expect(oauthError.parse(await response.json()).error).toBe(
        "invalid_client"
      );
      // No password prompt: the client did not use HTTP Basic.
      expect(response.headers.get("www-authenticate")).toBeNull();
    };

    await refused({});
    await refused(await signed(assertion({ key: otherKeys.privateKey })));
    // A key the document doesn't name.
    await refused(
      await signed(assertion({ key: otherKeys.privateKey, kid: "k2" }))
    );
    await refused(
      await signed(assertion({ audience: "https://elsewhere.example/token" }))
    );
    await refused(
      await signed(
        assertion({ expiresAt: Math.floor(Date.now() / 1000) - 3600 })
      )
    );
    await refused(await signed(assertion({ expiresAt: "1h" })));
    await refused({
      client_assertion_type: "urn:example:other",
      client_assertion: await assertion(),
    });

    // Used once: the same assertion again is refused.
    const once = await signed(assertion());
    const first = await refresh(refreshToken, once);
    expect(first.status).toBe(200);
    refreshToken = tokens.parse(await first.json()).refresh_token;
    await refused(once);

    // The token endpoint's URL, or the issuer, may be the audience.
    const byIssuer = await refresh(
      refreshToken,
      await signed(assertion({ audience: MCP_TEST_ORIGIN }))
    );

    expect(byIssuer.status).toBe(200);
  });

  it("keeps a used assertion while the clock tolerance would still take it", async () => {
    serveClient();

    let refreshToken = required(
      (
        await mcpAccessToken(cookie, {
          clientId,
          clientAuth: () => signed(assertion()),
        })
      ).refreshToken,
      "a refresh token"
    );

    // Expired 30 s ago: inside the 60 s clock tolerance, so still accepted once.
    const late = await signed(
      assertion({ expiresAt: Math.floor(Date.now() / 1000) - 30 })
    );

    const first = await refresh(refreshToken, late);
    expect(first.status).toBe(200);
    refreshToken = tokens.parse(await first.json()).refresh_token;

    // The cleanup runs; the replay must still find its jti.
    await hooks.scheduled();

    const replayed = await refresh(refreshToken, late);
    expect(replayed.status).toBe(401);
  });

  it("finds the signing key among several when the assertion names none", async () => {
    const host = "rotating.example";
    const rotating = `https://${host}/oauth/client.json`;
    const newer = await generateKeyPair("RS256", { extractable: true });

    // Mid-rotation: two RSA keys, neither with a kid.
    serveClient(host, async () => [
      { ...(await exportJWK(newer.publicKey)), alg: "RS256", use: "sig" },
      { ...(await exportJWK(keys.publicKey)), alg: "RS256", use: "sig" },
    ]);

    const signedIn = await mcpAccessToken(cookie, {
      clientId: rotating,
      clientAuth: () =>
        signed(assertion({ client: rotating, kid: "", key: keys.privateKey })),
    });

    const refreshed = await refresh(
      required(signedIn.refreshToken, "a refresh token"),
      await signed(
        assertion({ client: rotating, kid: "", key: newer.privateKey })
      ),
      rotating
    );

    expect(refreshed.status, await refreshed.clone().text()).toBe(200);

    // A key the client doesn't list still fails.
    const forged = await refresh(
      tokens.parse(await refreshed.json()).refresh_token,
      await signed(
        assertion({ client: rotating, kid: "", key: otherKeys.privateKey })
      ),
      rotating
    );

    expect(forged.status).toBe(401);
  });

  it("reads the document again for keys it lists itself once they rotate", async () => {
    const host = "inline.example";
    const inline = `https://${host}/oauth/client.json`;
    const newer = await generateKeyPair("RS256", { extractable: true });
    let listed = keys.publicKey;

    // The document lists its keys itself (`jwks`), without kids.
    internet.handle(async (request) => {
      if (request.target.hostname !== host) return undefined;

      if (request.url !== inline) return new Response(null, { status: 404 });

      return Response.json({
        client_id: inline,
        redirect_uris: [MCP_TEST_REDIRECT],
        token_endpoint_auth_method: "private_key_jwt",
        token_endpoint_auth_signing_alg: "RS256",
        client_name: "Inline Agent",
        jwks: {
          keys: [{ ...(await exportJWK(listed)), alg: "RS256", use: "sig" }],
        },
      });
    });

    const signedIn = await mcpAccessToken(cookie, {
      clientId: inline,
      clientAuth: () =>
        signed(assertion({ client: inline, kid: "", key: keys.privateKey })),
    });

    // The client moves to a new key, and a day passes for the stored document.
    listed = newer.publicKey;
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    await env.DB.prepare(
      "UPDATE oidc_clients SET metadata_fetched_at = ?, assertion_keys = json_set(assertion_keys, '$.fetchedAt', ?) WHERE id = ?"
    )
      .bind(dayAgo, dayAgo, inline)
      .run();

    const refreshed = await refresh(
      required(signedIn.refreshToken, "a refresh token"),
      await signed(
        assertion({ client: inline, kid: "", key: newer.privateKey })
      ),
      inline
    );

    expect(refreshed.status, await refreshed.clone().text()).toBe(200);

    // The old key is gone with the document that listed it.
    const old = await refresh(
      tokens.parse(await refreshed.json()).refresh_token,
      await signed(
        assertion({ client: inline, kid: "", key: keys.privateKey })
      ),
      inline
    );

    expect(old.status).toBe(401);
  });

  it("reads the document again when a public app starts signing", async () => {
    const host = "switching.example";
    const switching = `https://${host}/oauth/client.json`;
    let signs = false;

    internet.handle(async (request) => {
      if (request.target.hostname !== host) return undefined;

      if (request.url !== switching) return new Response(null, { status: 404 });

      return Response.json({
        client_id: switching,
        redirect_uris: [MCP_TEST_REDIRECT],
        client_name: "Switching Agent",
        ...(signs
          ? {
              token_endpoint_auth_method: "private_key_jwt",
              token_endpoint_auth_signing_alg: "RS256",
              jwks: {
                keys: [
                  {
                    ...(await exportJWK(keys.publicKey)),
                    kid: "k1",
                    alg: "RS256",
                  },
                ],
              },
            }
          : { token_endpoint_auth_method: "none" }),
      });
    });

    // Signed in as a public app, its document read a minute or more ago.
    const signedIn = await mcpAccessToken(cookie, { clientId: switching });
    signs = true;
    await env.DB.prepare(
      "UPDATE oidc_clients SET metadata_fetched_at = ? WHERE id = ?"
    )
      .bind(Date.now() - 2 * 60 * 1000, switching)
      .run();

    // Its refresh token outlives the switch: the refresh signs.
    const refreshed = await refresh(
      required(signedIn.refreshToken, "a refresh token"),
      await signed(assertion({ client: switching })),
      switching
    );

    expect(refreshed.status, await refreshed.clone().text()).toBe(200);

    // And back to a public app: a refresh without an assertion goes through.
    signs = false;
    await env.DB.prepare(
      "UPDATE oidc_clients SET metadata_fetched_at = ? WHERE id = ?"
    )
      .bind(Date.now() - 2 * 60 * 1000, switching)
      .run();

    const unsigned = await refresh(
      tokens.parse(await refreshed.json()).refresh_token,
      {},
      switching
    );

    expect(unsigned.status, await unsigned.clone().text()).toBe(200);
  });

  it("challenges for a password only a client that sent one", async () => {
    const authorize = new URL(`${MCP_TEST_ORIGIN}/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: "https://missing.example/oauth/client.json",
      redirect_uri: MCP_TEST_REDIRECT,
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    }).toString();
    internet.handle((request) =>
      request.target.hostname === "missing.example"
        ? new Response(null, { status: 404 })
        : undefined
    );

    const rejected = await worker.fetch(
      new Request(authorize, { headers: { cookie }, redirect: "manual" })
    );

    expect(rejected.status).toBe(401);
    expect(rejected.headers.get("www-authenticate")).toBeNull();

    const basic = await worker.fetch(
      new Request(TOKEN_ENDPOINT, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${btoa("unknown:secret")}`,
        },
        body: new URLSearchParams({ grant_type: "refresh_token" }),
      })
    );

    expect(basic.status).toBe(401);
    expect(basic.headers.get("www-authenticate")).toContain("Basic");
  });
});
