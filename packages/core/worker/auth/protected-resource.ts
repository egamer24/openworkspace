import type { Context } from "hono";

import { required } from "../../shared/invariant";
import { CORE_PATHS } from "../../shared/paths";
import { createDb } from "../db/client";
import type { AppEnv } from "../env";
import { protectedResourceAt } from "../modules";
import {
  authenticateAccessToken,
  moduleResourceMetadataUrl,
} from "../oidc/mcp-clients";
import { bearerToken, resourceUris } from "./middleware";

/** The installed resource at `path`; a module asking for one it didn't declare is a bug. */
function declaredResource(path: string) {
  return required(
    protectedResourceAt(path),
    `No module declares a protected resource at ${path}`
  );
}

/**
 * Who the request's bearer token signs in, for the module's protected
 * resource at `path` (`WorkspaceModule.protectedResources`): null without
 * one, or unless it was issued for this resource or the MCP endpoint (RFC
 * 8707). A token for the MCP endpoint is what an app that registered itself
 * gets when it names no resource, as most mail apps don't; it reaches the
 * module's routes with the module's scopes alone, nothing the MCP tools
 * don't already reach. A token for another module's resource is refused,
 * and a module's token never reaches the MCP endpoint. Its scopes come back
 * narrowed to the module's that the person may still use.
 */
export async function resourceAccessToken<E extends AppEnv>(
  c: Context<E>,
  path: string
) {
  const resource = declaredResource(path);
  const token = bearerToken(c.req.raw);

  if (!token) return null;

  const identity = await authenticateAccessToken(createDb(c.env.DB), token, [
    ...resourceUris(c, resource.path),
    ...resourceUris(c, CORE_PATHS.mcp),
  ]);

  if (!identity) return null;

  return {
    ...identity,
    scopes: identity.scopes.filter((scope) => resource.scopes.includes(scope)),
  };
}

/**
 * The `WWW-Authenticate` of a 401 from the protected resource at `path`
 * (RFC 6750, RFC 9728 §5.1): where its metadata is, so a client can find
 * where to sign in, and the scopes it takes; `invalid_token` when the
 * request sent a token.
 */
export function resourceChallenge<E extends AppEnv>(
  c: Context<E>,
  path: string
) {
  const resource = declaredResource(path);

  return [
    `Bearer resource_metadata="${moduleResourceMetadataUrl(new URL(c.req.url).origin, resource.path)}"`,
    `scope="${resource.scopes.join(" ")}"`,
    ...(bearerToken(c.req.raw) ? ['error="invalid_token"'] : []),
  ].join(", ");
}
