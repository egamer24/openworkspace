import { Hono } from "hono";
import { z } from "zod";

import { coreBackupSchema } from "../../shared/backup-schema";
import { changesTeams } from "../admin/access-changes";
import { holdsScope } from "../auth/permissions";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { zValidator } from "../lib/validator";
import { workspaceModules } from "../modules";
import { restoreCoreBackup } from "./core-data";
import { backupStatus, runBackupTick, startBackupRun } from "./job";
import {
  BackupObjectMismatch,
  OBJECT_NAME,
  splitRestoreBody,
  verifiedObject,
} from "./objects";

/** How long Run now works after it answers; the hourly cron does the rest. */
const RUN_NOW_BUDGET_MS = 20_000;

/** A line that names an object, by `<sha256>.<extension>`. */
const namingLine = z.object({ object: z.string().regex(OBJECT_NAME) });

/** Reads what a module left of a request body, so the client's upload ends cleanly. */
async function drain(body: ReadableStream<Uint8Array>) {
  if (body.locked) return;

  try {
    // oxlint-disable-next-line no-unused-vars -- only read to its end
    for await (const _chunk of body);
  } catch {
    // A damaged object the module didn't use: nothing was kept.
  }
}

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
   * and the bytes of the object it names, if any. The object is streamed
   * to the module, checked against the name's hash on the way, so it may
   * be as large as a request: Cloudflare takes 100 MB on the Free and Pro
   * plans, 200 MB on Business and 500 MB on Enterprise.
   */
  .post("/restore/:module", async (c) => {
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

    const body = c.req.raw.body
      ? await splitRestoreBody(c.req.raw.body)
      : { line: new Uint8Array(0), rest: null };

    if (body === null) {
      return apiError(c, 413, "TOO_LARGE", "The JSON line is too large");
    }

    let line: unknown;

    try {
      line = JSON.parse(new TextDecoder().decode(body.line));
    } catch {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "The body starts with a JSON line"
      );
    }

    // The object's size is what the request holds after the line and its newline.
    const size =
      Number(c.req.header("content-length")) - body.line.byteLength - 1;

    const sha256 = namingLine.safeParse(line).data?.object.slice(0, 64);
    let checked: ReturnType<typeof verifiedObject> | null = null;

    if (body.rest) {
      if (!Number.isSafeInteger(size) || (size > 0 && !sha256)) {
        await body.rest.cancel();

        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "An object needs the request's Content-Length and a line that names it"
        );
      }

      if (sha256 && size > 0) checked = verifiedObject(body.rest, size, sha256);
      else await body.rest.cancel();
    }

    const item = {
      folder: c.req.query("folder") ?? "",
      line,
      object: checked?.object ?? null,
    };

    // What the module's own routes would ask of this request for the same data.
    const missing = module.backup
      .restoreScopes({ folder: item.folder, line })
      .filter((scope) => !holdsScope(c, scope));

    if (missing.length) {
      if (item.object) await drain(item.object.body);

      return c.json({
        ok: true as const,
        status: "skipped" as const,
        reason: `this sign-in lacks ${missing.join(", ")}`,
      });
    }

    try {
      const result = await module.backup.restore(c, item);

      if (!checked?.mismatch()) {
        if (item.object) await drain(item.object.body);

        return c.json({ ok: true as const, ...result });
      }
    } catch (error) {
      if (!checked?.mismatch()) throw error;
    }

    return apiError(
      c,
      422,
      "UNPROCESSABLE",
      new BackupObjectMismatch().message
    );
  });
