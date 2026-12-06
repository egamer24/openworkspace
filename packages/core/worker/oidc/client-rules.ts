import { required } from "../../shared/invariant";
import { isPrivilegedScope } from "../../shared/oidc";
import type { OidcClientRegistration, OidcClientType } from "../../shared/oidc";
import { CORE_PATHS } from "../../shared/paths";
import { pkceRequired } from "../../shared/sso-defaults";
import { protectedResourceAt, workspaceProtectedResources } from "../modules";
import { OidcError } from "./errors";
import {
  defaultSelfRegisteredScopes,
  expandScopeAliases,
  workspaceScopeIds,
} from "./scopes";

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
 * Identity scopes a self-registered client (an MCP client) may ask for, so
 * an agent's host can tell whose workspace it reached (ChatGPT asks for
 * these whenever they are offered). Not `groups`: which teams are sent to an
 * app is set by an administrator, and these apps have none.
 */
const selfRegisteredIdentityScopes = ["openid", "profile", "email"];

/**
 * What a self-registered client may ask for: workspace scopes, refresh
 * tokens and `selfRegisteredIdentityScopes`. Anything else it asks for is
 * left out (RFC 6749 section 3.3), since some clients ask for every scope
 * the server lists; if nothing is left, the request is refused. Asking for
 * nothing gets `defaultSelfRegisteredScopes()`.
 */
export function selfRegisteredScopes(requested: readonly string[]) {
  const unique = expandScopeAliases(requested);

  if (!unique.length) return defaultSelfRegisteredScopes();

  const allowed = new Set([
    ...workspaceScopeIds(),
    ...selfRegisteredIdentityScopes,
    "offline_access",
  ]);

  const kept = unique.filter((scope) => allowed.has(scope));

  if (!kept.length) {
    throw new OidcError(
      "invalid_scope",
      `This app may not request: ${unique.join(" ")}`
    );
  }

  return kept;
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
     * The scopes an authorization request gets of what it asks for. An
     * administrator's app must ask for openid and gets its allowed scopes;
     * a self-registered one `selfRegisteredScopes`.
     */
    requestedScopes(requested: readonly string[]) {
      if (selfRegistered) return selfRegisteredScopes(requested);
      const unique = expandScopeAliases(requested);

      if (!unique.includes("openid")) {
        throw new OidcError("invalid_scope", "The openid scope is required");
      }

      // RFC 6749 section 3.3: what the administrator did not allow is left
      // out, so an app asking for a fixed set still signs in.
      const granted = unique.filter((scope) =>
        client.allowedScopes.includes(scope)
      );

      if (!granted.includes("openid")) {
        throw new OidcError(
          "invalid_scope",
          "This app is not allowed the openid scope"
        );
      }

      return granted;
    },
    /**
     * Scopes a code or refresh token already carries, checked against what
     * the client may still hold. Unlike a request, an empty list stays empty.
     */
    grantedScopes(scopes: readonly string[]) {
      if (!scopes.length) return [];

      const allowed = selfRegistered
        ? selfRegisteredScopes(scopes)
        : client.allowedScopes;

      if (scopes.some((scope) => !allowed.includes(scope))) {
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
