import { Hono } from "hono";

import type { AppEnv, WorkspaceModule } from "../../worker/module-api.ts";
import { oauthScope, requireAuth } from "../../worker/module-api.ts";

/**
 * A module only core's test stack installs (stack.ts), for oauth-scopes.test.ts:
 * routes that stack scope declarations the way a module may, which core's
 * own routes don't. /api/probe/* needs probe.read; /api/probe/write needs
 * probe.write as well, and so does /api/probe/handled, a sub-app with its
 * own error handler (Hono wraps such a sub-app's handlers). /api/unscoped
 * declares no scope. It also has a cron schedule of its own (stack.ts), and
 * records the schedules its `scheduled` ran for (`probeSchedules`).
 */

const ok = (c: { json: (body: { ok: true }) => Response }) =>
  c.json({ ok: true });

const handled = new Hono<AppEnv>()
  .onError((_error, c) => c.json({ ok: false as const }, 500))
  .get("/", oauthScope("probe.write"), ok);

/** The `controller.cron` of each run of the probe's `scheduled`, in order. */
export const probeSchedules: string[] = [];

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
    scheduled: (controller) => {
      probeSchedules.push(controller.cron);

      return Promise.resolve();
    },
  } satisfies WorkspaceModule;
}
