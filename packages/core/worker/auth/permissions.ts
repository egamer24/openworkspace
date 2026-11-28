import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

import { ACCESS_SCOPE } from "../../shared/oidc";
import type { WorkspacePermission } from "../../shared/workspace";
import type { AppEnv, SessionUser } from "../env";
import { apiError } from "../lib/http";
import { workspacePermissions } from "../modules";

/** Everything the user may manage: all of it for administrators, otherwise what they were given. */
export function effectivePermissions(
  user: Pick<SessionUser, "role" | "permissions">
) {
  const ids = workspacePermissions().map((permission) => permission.id);

  if (user.role === "admin") return ids;
  const granted = new Set(user.permissions);

  return ids.filter((permission) => granted.has(permission));
}

/**
 * What this request may manage: the signed-in person's permissions, and for
 * an app's OAuth token only those its granted scopes hand it.
 */
export function requestPermissions(c: Context<AppEnv>) {
  const permissions = effectivePermissions(c.get("user"));

  if (c.get("authKind") !== "oauth") return permissions;
  const granted = new Set(c.get("oauthScopes"));

  const scoped = new Set(
    workspacePermissions()
      .filter((item) => granted.has(item.scope))
      .map((item) => item.id)
  );

  return permissions.filter((permission) => scoped.has(permission));
}

/**
 * Whether this request holds `permission`: an administrator's session holds
 * them all, and an app's OAuth token only those its scopes hand it, an
 * administrator's included (requestPermissions).
 */
export function can(c: Context<AppEnv>, permission: WorkspacePermission) {
  return requestPermissions(c).includes(permission);
}

/**
 * Whether this request may do what `scope` covers: a permission's scope
 * needs that permission (`can`); any other scope binds only an app's OAuth
 * token, as `oauthScope` does, and a browser session holds it.
 */
export function holdsScope(c: Context<AppEnv>, scope: string) {
  const permission = workspacePermissions().find(
    (item) => item.scope === scope
  );

  if (permission) return can(c, permission.id);

  return c.get("authKind") !== "oauth" || c.get("oauthScopes").includes(scope);
}

/**
 * The one rule for acting on someone's administrator powers: making someone
 * an administrator, changing what they may manage, or a link that signs in as
 * someone with powers or an account. An app's OAuth token needs admin.access
 * for it, which only an administrator's carries; a browser session passes.
 * Whom a request may act on is the target guard's (target-guard.ts). The
 * refusal to send, or null.
 */
export function adminAccessRefusal(c: Context<AppEnv>) {
  if (holdsScope(c, ACCESS_SCOPE)) return null;
  c.header(
    "www-authenticate",
    `Bearer error="insufficient_scope", scope="${ACCESS_SCOPE}"`
  );

  return apiError(
    c,
    403,
    "FORBIDDEN",
    `This app was not given access to this (it needs ${ACCESS_SCOPE})`
  );
}

/**
 * Whether this request acts with an administrator's powers for something
 * only administrators do: an administrator, and for an app's OAuth token
 * only with admin.access (`adminAccessRefusal`).
 */
export function actsAsAdministrator(c: Context<AppEnv>) {
  return c.get("user").role === "admin" && holdsScope(c, ACCESS_SCOPE);
}

/**
 * Why this request may not do what only administrators do
 * (`actsAsAdministrator`): an app's token without admin.access gets that
 * refusal, anyone else who is not an administrator `message`. Null when it may.
 */
export function administratorRefusal(c: Context<AppEnv>, message: string) {
  if (actsAsAdministrator(c)) return null;

  return adminAccessRefusal(c) ?? apiError(c, 403, "FORBIDDEN", message);
}

/** Lets the request through only if the signed-in user holds `permission`. */
export function requirePermission(permission: WorkspacePermission) {
  return createMiddleware<AppEnv>(async (c, next) => {
    if (!can(c, permission)) {
      return apiError(
        c,
        403,
        "FORBIDDEN",
        "You do not have permission to manage this"
      );
    }

    await next();
  });
}

/** Admin area entry: administrators, and members given something to manage. */
export const requireAnyPermission = createMiddleware<AppEnv>(
  async (c, next) => {
    if (requestPermissions(c).length === 0) {
      return apiError(c, 403, "FORBIDDEN", "Administrator access is required");
    }

    await next();
  }
);

/** The signed-in user as the app sees it: profile and what they may manage. */
export function sessionUserDetails(user: SessionUser) {
  return { ...user, permissions: effectivePermissions(user) };
}
