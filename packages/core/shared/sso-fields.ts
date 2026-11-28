/**
 * The fields single sign-on apps are made of, checked the same way wherever
 * an app comes from: the admin API, the deployment's declarations, or a
 * backup being restored.
 */
import { z } from "zod";

const XML_1_0_CHARACTERS =
  // oxlint-disable-next-line no-control-regex -- XML 1.0's Char production lists these control characters
  /^[\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;

export function isValidXmlCharacters(value: string) {
  return XML_1_0_CHARACTERS.test(value);
}

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function hasAllowedWebScheme(url: URL) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopbackHosts.has(url.hostname))
  );
}

export function isAllowedOidcRedirectUri(value: string) {
  try {
    const url = new URL(value);

    return (
      hasAllowedWebScheme(url) && !url.username && !url.password && !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * Schemes that are never an app's own: the web's (HTTP is only for
 * loopback), and ones a browser runs, reads or hands to the system.
 */
const notAppSchemes = new Set([
  "http:",
  "https:",
  // oxlint-disable-next-line no-script-url -- the scheme refused, not a link
  "javascript:",
  "vbscript:",
  "data:",
  "blob:",
  "file:",
  "filesystem:",
  "about:",
  "view-source:",
  "intent:",
  "ws:",
  "wss:",
  "ftp:",
]);

/**
 * A native app's own scheme (RFC 8252 section 7.1), where its sign-in
 * comes back to it: app.immich:///oauth-callback, audiobookshelf://oauth.
 * Any app on the device can claim a scheme, so the code it carries must be
 * useless alone: a public client's needs its PKCE verifier, and a
 * confidential client's (Immich's server, its app only relays the code)
 * its secret.
 */
export function usesAppScheme(value: string) {
  try {
    const url = new URL(value);

    return (
      !notAppSchemes.has(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/** Where an OIDC app may send people back: the web's addresses, or the app's own scheme. */
export function isAllowedOidcClientRedirectUri(value: string) {
  return isAllowedOidcRedirectUri(value) || usesAppScheme(value);
}

export function normalizeAllowedOidcOrigin(value: string) {
  try {
    const url = new URL(value);

    if (
      !hasAllowedWebScheme(url) ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return null;
    }

    return url.origin;
  } catch {
    return null;
  }
}

export const XML_CHARACTERS_ERROR =
  "Value contains characters that are not allowed in XML";

/**
 * SAML names a service provider by a URI: usually a URL, sometimes a URN such
 * as urn:amazon:webservices. Older Google Workspace setups use a bare name
 * like google.com or google.com/a/example.com, so that form is accepted too.
 */
export function isSamlEntityId(value: string) {
  if (
    value.length > 1024 ||
    /\s/u.test(value) ||
    !isValidXmlCharacters(value)
  ) {
    return false;
  }

  if (/^https?:/iu.test(value)) {
    try {
      const url = new URL(value);

      return Boolean(url.hostname) && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  return (
    /^[a-z][a-z0-9+.-]*:[^\s]+$/iu.test(value) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?$/iu.test(value)
  );
}

/** A web address an app receives people at: HTTPS (or HTTP on loopback), no fragment. */
export const redirectUriSchema = z
  .url()
  .max(2048)
  .refine(
    isAllowedOidcRedirectUri,
    "Redirect URI must use HTTPS, except HTTP loopback addresses, and have no fragment"
  );

/** Where an OIDC app sends people back: a web address, or its own scheme. */
export const oidcRedirectUriSchema = z
  .string()
  .max(2048)
  .refine(
    isAllowedOidcClientRedirectUri,
    "Redirect URI must use HTTPS, HTTP on a loopback address, or the app's own scheme, and have no fragment"
  );

/** An origin an app's browser code calls from, normalized to scheme and host. */
export const originSchema = z
  .url()
  .max(2048)
  .transform((value, context) => {
    const origin = normalizeAllowedOidcOrigin(value);

    if (!origin) {
      context.addIssue({
        code: "custom",
        message:
          "Origin must be HTTPS or an HTTP loopback origin without a path",
      });

      return z.NEVER;
    }

    return origin;
  });

/** Called by the Worker, never by a browser, so only public HTTPS is useful. */
export const serverCallbackUrlSchema = z
  .url()
  .max(2048)
  .refine((value) => {
    const url = new URL(value);

    return (
      url.protocol === "https:" && !url.username && !url.password && !url.hash
    );
  }, "Use an HTTPS URL without credentials or a fragment");

export const samlEntityIdSchema = z
  .string()
  .trim()
  .min(1)
  .refine(
    isSamlEntityId,
    "Entity ID must be a URL, a URN, or a name like google.com, without spaces"
  );

/** Where a SAML app takes its assertions. */
export const acsUrlSchema = redirectUriSchema.refine(
  isValidXmlCharacters,
  XML_CHARACTERS_ERROR
);

/** An attribute name in SAML assertions. */
export const samlAttributeNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(isValidXmlCharacters, XML_CHARACTERS_ERROR);
