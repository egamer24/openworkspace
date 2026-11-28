import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { coreBackupSchema } from "../../shared/backup-schema";
import { changesTeams } from "../admin/access-changes";
import { holdsScope } from "../auth/permissions";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { zValidator } from "../lib/validator";
import { workspaceModules } from "../modules";
import { restoreCoreBackup } from "./core-data";
import { backupStatus, runBackupTick, startBackupRun } from "./job";

/** How long Run now works after it answers; the hourly cron does the rest. */
const RUN_NOW_BUDGET_MS = 20_000;

/** A restored line and its object: mail's 25 MiB, and room for the line. */
const MAX_RESTORE_BYTES = 26 * 1024 * 1024;

/**
 * Administration → Backups, at /api/admin/backups: administrators only (the
 * admin access guard keeps sections without a permission to them), and an
 * app needs `admin.workspace`.
 */
export const backupAdminRoutes = new Hono<AppEnv>()
  .get("/", async (c) =>
    c.json({ ok: true as const, ...(await backupStatus(c.env)) })
  )
  .post("/run", async (c) => {
    if (!(await backupStatus(c.env)).enabled) {
      return apiError(
        c,
        409,
        "NOT_READY",
        "Backups are off: deploy with OpenWorkspace({ backups: {} })"
      );
    }

    const id = await startBackupRun(c.env);

    if (!id) return apiError(c, 409, "CONFLICT", "A backup is already running");
    c.executionCtx.waitUntil(
      runBackupTick(c.env, new Date(), RUN_NOW_BUDGET_MS)
    );

    return c.json({ ok: true as const, id }, 202);
  })
  /** `import backup`: core.json, before any module's lines. */
  .post(
    "/restore",
    // It recreates people and teams.
    changesTeams,
    zValidator("json", coreBackupSchema),
    async (c) => {
      const result = await restoreCoreBackup(c, c.req.valid("json"));

      return c.json({ ok: true as const, ...result });
    }
  )
  /**
   * `import backup`: one line of a module's part, as JSON, then a newline
   * and the bytes of the object it names, if any.
   */
  .post(
    "/restore/:module",
    bodyLimit({
      maxSize: MAX_RESTORE_BYTES,
      onError: (c) =>
        apiError(c, 413, "TOO_LARGE", "The line and object are too large"),
    }),
    async (c) => {
      const module = workspaceModules().find(
        (candidate) => candidate.name === c.req.param("module")
      );

      // Its module isn't installed here: the line waits for a workspace that has it.
      if (!module?.backup) {
        return c.json({
          ok: true as const,
          status: "skipped" as const,
          reason: "its module is not installed here",
        });
      }

      const bytes = new Uint8Array(await c.req.arrayBuffer());
      const newline = bytes.indexOf(10);
      let line: unknown;

      try {
        line = JSON.parse(
          new TextDecoder().decode(
            newline === -1 ? bytes : bytes.subarray(0, newline)
          )
        );
      } catch {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "The body starts with a JSON line"
        );
      }

      const object = newline === -1 ? null : bytes.subarray(newline + 1);

      const item = {
        folder: c.req.query("folder") ?? "",
        line,
        object: object?.byteLength ? object : null,
      };

      // What the module's own routes would ask of this request for the same data.
      const missing = module.backup
        .restoreScopes(item)
        .filter((scope) => !holdsScope(c, scope));

      if (missing.length) {
        return c.json({
          ok: true as const,
          status: "skipped" as const,
          reason: `this sign-in lacks ${missing.join(", ")}`,
        });
      }

      const result = await module.backup.restore(c, item);

      return c.json({ ok: true as const, ...result });
    }
  );
