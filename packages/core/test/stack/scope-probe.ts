import { Hono } from "hono";

import type { AppEnv, WorkspaceModule } from "../../worker/module-api.ts";
import {
  oauthScope,
  requireAuth,
  resourceAccessToken,
  resourceChallenge,
} from "../../worker/module-api.ts";

/**
 * A module only core's test stack installs (stack.ts), for oauth-scopes.test.ts:
 * routes that stack scope declarations the way a module may, which core's
 * own routes don't. /api/probe/* needs probe.read; /api/probe/write needs
 * probe.write as well, and so does /api/probe/handled, a sub-app with its
 * own error handler (Hono wraps such a sub-app's handlers). /api/unscoped
 * declares no scope. It also has a cron schedule of its own (stack.ts), and
 * records the schedules its `scheduled` ran for (`probeSchedules`). For
 * protected-resources.test.ts, it serves an OAuth protected resource at
 * /probe, whose GET /probe/whoami answers with the token's scopes.
 */

const ok = (c: { json: (body: { ok: true }) => Response }) =>
  c.json({ ok: true });

const handled = new Hono<AppEnv>()
  .onError((_error, c) => c.json({ ok: false as const }, 500))
  .get("/", oauthScope("probe.write"), ok);

/** The `controller.cron` of each run of the probe's `scheduled`, in order. */
export const probeSchedules: string[] = [];

/** The probe's protected resource, as a module like mail serves JMAP. */
export const PROBE_RESOURCE_PATH = "/probe";

const resourceRoutes = new Hono<AppEnv>().get(
  `${PROBE_RESOURCE_PATH}/whoami`,
  async (c) => {
    const identity = await resourceAccessToken(c, PROBE_RESOURCE_PATH);

    if (!identity) {
      c.header("www-authenticate", resourceChallenge(c, PROBE_RESOURCE_PATH));

      return c.json({ ok: false as const }, 401);
    }

    return c.json({ ok: true as const, scopes: identity.scopes });
  }
);

export default function scopeProbe() {
  return {
    name: "probe",
    oauthScopes: {
      group: "probe",
      title: "Scope probe",
      scopes: [
        { id: "probe.read", label: "Read the probe" },
        { id: "probe.write", label: "Write the probe" },
      ],
    },
    accountApi: new Hono<AppEnv>()
      .use("/unscoped", requireAuth)
      .get("/unscoped", ok)
      .use("/probe/*", requireAuth, oauthScope("probe.read"))
      .get("/probe/read", ok)
      .get("/probe/write", oauthScope("probe.write"), ok)
      .route("/probe/handled", handled),
    routes: resourceRoutes,
    protectedResources: [{ path: PROBE_RESOURCE_PATH, name: "Scope probe" }],
    scheduled: (controller) => {
      probeSchedules.push(controller.cron);

      return Promise.resolve();
    },
  } satisfies WorkspaceModule;
}
