import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  isAllowedOidcClientRedirectUri,
  isAllowedOidcRedirectUri,
  normalizeAllowedOidcOrigin,
} from "../../shared/sso-fields.ts";
import type { AppEnv } from "../../worker/env.ts";
import { registersRedirect } from "../../worker/oidc/client-rules.ts";
import { oidcIssuer, publicJwks } from "../../worker/oidc/keys.ts";
import { nameParts } from "../../worker/oidc/service.ts";

// A deployment's bindings: its origin and signing key.
// SAFETY: the OIDC key and issuer helpers read only the origin, mock-auth flag, and signing key set here.
const env = {
  IDENTITY_PROVIDER_ORIGIN: "http://example.test",
  ALLOW_MOCK_AUTH: "true",
  OIDC_SIGNING_PRIVATE_JWK: JSON.stringify(
    generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      format: "jwk",
    })
  ),
} as AppEnv["Bindings"];

describe("OIDC URL validation", () => {
  it("only permits HTTP as the mock issuer protocol", () => {
    expect(
      oidcIssuer({
        IDENTITY_PROVIDER_ORIGIN: "http://idp.example.test",
        ALLOW_MOCK_AUTH: "true",
      })
    ).toBe("http://idp.example.test");
    expect(() =>
      oidcIssuer({
        IDENTITY_PROVIDER_ORIGIN: "ftp://idp.example.test",
        ALLOW_MOCK_AUTH: "true",
      })
    ).toThrow(/Identity provider origin/u);
  });

  it("only permits HTTPS and HTTP loopback URLs", () => {
    expect(isAllowedOidcRedirectUri("https://app.example.test/callback")).toBe(
      true
    );
    expect(isAllowedOidcRedirectUri("http://127.0.0.1:4321/callback")).toBe(
      true
    );
    expect(isAllowedOidcRedirectUri("http://[::1]:4321/callback")).toBe(true);
    expect(isAllowedOidcRedirectUri("ftp://localhost/callback")).toBe(false);
    // oxlint-disable-next-line no-script-url -- checks that javascript: URLs are rejected
    expect(isAllowedOidcRedirectUri("javascript://localhost/callback")).toBe(
      false
    );
    expect(
      isAllowedOidcRedirectUri("https://app.example.test/callback#code")
    ).toBe(false);
  });

  it("lets an OIDC app come back at its own scheme, but no scheme a browser runs", () => {
    expect(isAllowedOidcClientRedirectUri("app.immich:///oauth-callback")).toBe(
      true
    );
    expect(isAllowedOidcClientRedirectUri("audiobookshelf://oauth")).toBe(true);
    expect(
      isAllowedOidcClientRedirectUri(
        "cursor://anysphere.cursor-mcp/oauth/callback"
      )
    ).toBe(true);
    expect(
      isAllowedOidcClientRedirectUri("com.example.app:/oauth2redirect")
    ).toBe(true);
    expect(
      isAllowedOidcClientRedirectUri("https://app.example.test/callback")
    ).toBe(true);
    // The web's rule still holds for web addresses and SAML ACS URLs.
    expect(isAllowedOidcRedirectUri("app.immich:///oauth-callback")).toBe(
      false
    );

    for (const uri of [
      // oxlint-disable-next-line no-script-url -- checks that javascript: URLs are rejected
      "javascript:alert(1)",
      "data:text/html,hi",
      "vbscript:msgbox(1)",
      "blob:https://app.example.test/1",
      "about:blank",
      "ws://localhost/callback",
      "file:///etc/passwd",
      "intent://scan/#Intent;scheme=zxing;end",
      "http://app.example.test/callback",
      "myapp://callback#code",
      "myapp://user:secret@callback",
    ]) {
      expect(isAllowedOidcClientRedirectUri(uri)).toBe(false);
    }
  });

  it("normalizes safe browser origins without accepting null origins", () => {
    expect(normalizeAllowedOidcOrigin("https://APP.example.test")).toBe(
      "https://app.example.test"
    );
    expect(normalizeAllowedOidcOrigin("http://localhost:5173")).toBe(
      "http://localhost:5173"
    );
    expect(normalizeAllowedOidcOrigin("custom://localhost")).toBeNull();
    expect(normalizeAllowedOidcOrigin("https://user@example.test")).toBeNull();
  });

  it("rejects OIDC RSA signing keys smaller than 2048 bits", async () => {
    const privateJwk = generateKeyPairSync("rsa", {
      modulusLength: 1024,
    }).privateKey.export({ format: "jwk" });

    await expect(
      publicJwks({
        ...env,
        OIDC_SIGNING_PRIVATE_JWK: JSON.stringify(privateJwk),
      })
    ).rejects.toThrow(/at least 2048 bits/u);
  });
});

describe("registered redirect URIs", () => {
  const registered = [
    "https://app.example.test/callback",
    "http://127.0.0.1/callback",
    "http://[::1]:8080/cb",
    "http://localhost:3000/cb",
  ];

  it.each([
    ["https://app.example.test/callback", true],
    ["https://app.example.test/callback/", false],
    ["https://app.example.test:8443/callback", false],
    ["http://127.0.0.1/callback", true],
    ["http://127.0.0.1:53682/callback", true],
    ["http://127.0.0.1:53682/other", false],
    ["http://127.0.0.1:53682/callback?x=1", false],
    ["https://127.0.0.1:53682/callback", false],
    ["http://[::1]:49152/cb", true],
    ["http://localhost:3000/cb", true],
    ["http://localhost:3001/cb", true],
    ["http://localhost:3001/other", false],
    ["https://localhost:3001/cb", false],
    ["http://localhost.example.test:3001/cb", false],
    ["not a url", false],
  ])("%s → %p", (uri, expected) => {
    expect(registersRedirect(registered, uri)).toBe(expected);
  });
});

describe("given and family names from a person's name", () => {
  it.each([
    ["Ada Lovelace", { given_name: "Ada", family_name: "Lovelace" }],
    [
      "Jean-Luc van der Berg",
      { given_name: "Jean-Luc", family_name: "van der Berg" },
    ],
    ["  Grace   Hopper ", { given_name: "Grace", family_name: "Hopper" }],
    ["Madonna", {}],
    ["", {}],
  ])("%p", (name, parts) => {
    expect(nameParts(name)).toEqual(parts);
  });
});
