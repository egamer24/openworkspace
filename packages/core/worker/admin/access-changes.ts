import type { Context } from "hono";
import { createMiddleware } from "hono/factory";

import type { AppEnv } from "../env";
import { accessChanged } from "../sso/access";
import { reapplyDeclaredSsoApps } from "../sso/declared-apps";

/**
 * On a route that may change who may use which app (people, their
 * addresses, teams, an app's access teams, a restore): once it succeeded,
 * lost OIDC access is revoked and provisioned apps sync (`accessChanged`).
 */
export const changesAccess = createMiddleware<AppEnv>(async (c, next) => {
  await next();

  if (c.res.status >= 400) return;
  await followAccessChange(c, false);
});

/** `changesAccess` for a route that changes teams, which the deployment's declared apps name. */
export const changesTeams = createMiddleware<AppEnv>(async (c, next) => {
  await next();

  if (c.res.status >= 400) return;
  await followAccessChange(c, true);
});

/**
 * What follows a change that was stored: its failure is logged, not
 * answered, since the change itself succeeded (and the hourly sync and
 * sign-in's own checks catch up).
 */
export async function followAccessChange(
  c: Context<AppEnv>,
  rebindTeams: boolean
) {
  try {
    if (rebindTeams) await reapplyDeclaredSsoApps(c.env);
    await accessChanged(c.env);
  } catch (error) {
    console.error("Could not follow a change of access", error);
  }
}
