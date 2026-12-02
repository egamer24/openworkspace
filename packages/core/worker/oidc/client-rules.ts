import { required } from "../../shared/invariant";
import { isPrivilegedScope } from "../../shared/oidc";
import type { OidcClientRegistration, OidcClientType } from "../../shared/oidc";
import { CORE_PATHS } from "../../shared/paths";
import { pkceRequired } from "../../shared/sso-defaults";
import { protectedResourceAt, workspaceProtectedResources } from "../modules";
import { OidcError } from "./errors";
import { defaultSelfRegisteredScopes, workspaceScopeIds } from "./scopes";

/** The MCP server's canonical resource URI (RFC 8707). */
export function mcpResourceUri(origin: string) {
  return `${origin}${CORE_PATHS.mcp}`;
}

/** The module's protected resource that `resource` (a normalized URI) names, if any. */
function moduleResource(resource: string) {
  return protectedResourceAt(new URL(resource).pathname);
}

/**
 * Of `scopes`, those a token for `resource` may carry: for a module's
 * protected resource, the module's own and identity scopes, since its
 * routes are all the token reaches; for the MCP endpoint, all of them.
 */
export function resourceScopes(
  scopes: readonly string[],
  resource: string | null
) {
  const module = resource === null ? undefined : moduleResource(resource);

  if (!module) return [...scopes];

  return scopes.filter(
    (scope) => !isPrivilegedScope(scope) || module.scopes.includes(scope)
  );
}

/**
 * What a self-registered client (an MCP client) may ask for: workspace
 * scopes and refresh tokens, no identity scopes. It gets exactly what it
 * asks for, or `defaultSelfRegisteredScopes()` when it asks for nothing.
 */
export function selfRegisteredScopes(requested: readonly string[]) {
  const unique = [...new Set(requested)];
  const allowed = new Set([...workspaceScopeIds(), "offline_access"]);

  if (!unique.length) return defaultSelfRegisteredScopes();
  const unknown = unique.filter((scope) => !allowed.has(scope));

  if (unknown.length) {
    throw new OidcError(
      "invalid_scope",
      `This app may not request: ${unknown.join(" ")}`
    );
  }

  return unique;
}

/** A `resource` parameter naming this server's MCP endpoint or a module's protected resource, normalized. */
export function parseResource(resource: string, origins: readonly string[]) {
  let url: URL;

  try {
    url = new URL(resource);
  } catch {
    throw new OidcError("invalid_target", "resource must be an absolute URI");
  }

  const path = url.pathname.replace(/\/$/u, "");

  if (
    url.hash ||
    url.search ||
    (path !== CORE_PATHS.mcp && !protectedResourceAt(path)) ||
    !origins.includes(url.origin)
  ) {
    throw new OidcError(
      "invalid_target",
      "resource must be this server's MCP endpoint or another resource it serves"
    );
  }

  return `${url.origin}${path}`;
}

/**
 * The rules an OIDC client is held to, in one place, by how it came to be:
 * added by an administrator (or declared), or registered by itself (an MCP
 * client, by RFC 7591 or a metadata document).
 */
export function clientRules(client: {
  registration: OidcClientRegistration;
  allowedScopes: readonly string[];
  trusted: boolean;
  clientType: OidcClientType;
  requirePkce: boolean;
}) {
  const selfRegistered = client.registration !== "admin";

  return {
    /** A self-registered client: OAuth only, managed apart from SSO apps. */
    selfRegistered,
    /** Whether an authorization must carry a PKCE challenge. */
    pkceRequired: pkceRequired(client),
    /**
     * The scopes an authorization request may ask for. An administrator's
     * app asks for openid and its allowed scopes; a self-registered one for
     * workspace scopes (`selfRegisteredScopes`).
     */
    requestedScopes(requested: readonly string[]) {
      if (selfRegistered) return selfRegisteredScopes(requested);
      const unique = [...new Set(requested)];

      if (!unique.includes("openid")) {
        throw new OidcError("invalid_scope", "The openid scope is required");
      }

      if (unique.some((scope) => !client.allowedScopes.includes(scope))) {
        throw new OidcError(
          "invalid_scope",
          "One or more requested scopes are not allowed"
        );
      }

      return unique;
    },
    /**
     * Scopes a code or refresh token already carries, checked against what
     * the client may still hold. Unlike a request, an empty list stays empty.
     */
    grantedScopes(scopes: readonly string[]) {
      if (!scopes.length) return [];

      if (selfRegistered) return selfRegisteredScopes(scopes);

      if (scopes.some((scope) => !client.allowedScopes.includes(scope))) {
        throw new OidcError(
          "invalid_scope",
          "One or more granted scopes are no longer allowed"
        );
      }

      return [...scopes];
    },
    /**
     * RFC 8707: the resource a token is for, this server's MCP endpoint or
     * a module's protected resource, at one of `origins`. Without one, a
     * request for workspace scopes gets the resource that serves them: a
     * module's (its first) when an administrator's app asks for that
     * module's scopes alone (a mail app gets JMAP), else the MCP endpoint
     * and the account API behind it. A request for identity scopes alone is
     * for no resource. Null means none.
     */
    resource(
      scopes: readonly string[],
      resource: string | null,
      origins: readonly string[]
    ) {
      if (resource === null) {
        const workspace = scopes.filter(isPrivilegedScope);

        if (!workspace.length) return null;

        const origin = required(origins[0], "The workspace has an origin");

        const module = selfRegistered
          ? undefined
          : workspaceProtectedResources().find((candidate) =>
              workspace.every((scope) => candidate.scopes.includes(scope))
            );

        return module ? `${origin}${module.path}` : mcpResourceUri(origin);
      }

      if (!selfRegistered && !client.allowedScopes.some(isPrivilegedScope)) {
        throw new OidcError(
          "invalid_target",
          "This client cannot request a resource"
        );
      }

      return parseResource(resource, origins);
    },
    /**
     * Whether a request may go straight back to the app: it is trusted, or
     * the person approved these scopes before. Never when it asks for mail
     * or administration; the person sees that request every time.
     */
    consentMaySkip(scopes: readonly string[], hasExistingGrant: boolean) {
      if (scopes.some(isPrivilegedScope)) return false;

      return client.trusted || hasExistingGrant;
    },
  };
}

const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Whether the app registered `redirectUri`. A native app's loopback
 * redirect may use any port (RFC 8252 §7.3), since it listens on whichever
 * is free: by IP, or as `localhost`, which Claude Code's client metadata
 * names (`http://localhost/callback`). Everything else must match exactly.
 */
export function registersRedirect(
  registered: readonly string[],
  redirectUri: string
) {
  if (registered.includes(redirectUri)) return true;

  if (!URL.canParse(redirectUri)) return false;

  const asked = new URL(redirectUri);

  if (asked.protocol !== "http:" || !loopbackHosts.has(asked.hostname)) {
    return false;
  }

  asked.port = "";

  return registered.some((uri) => {
    if (!URL.canParse(uri)) return false;

    const known = new URL(uri);

    if (known.protocol !== "http:" || !loopbackHosts.has(known.hostname)) {
      return false;
    }

    known.port = "";

    return known.href === asked.href;
  });
}
