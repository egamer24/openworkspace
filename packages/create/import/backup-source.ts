import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { z } from "zod";

import { coreBackupSchema } from "#backup-schema";

import { parseCliArgs } from "./args.ts";
import {
  backupItems,
  inspectSnapshot,
  readBackupObject,
  restoreBody,
  sha256,
} from "./backup-snapshot.ts";
import type { BackupLine } from "./backup-snapshot.ts";
import {
  commonOptions,
  concurrency,
  connect,
  reportedRun,
  UsageError,
} from "./cli.ts";
import type { CliDeps } from "./cli.ts";
import { ResumeState, runResumable } from "./uploader.ts";
import type { Workspace } from "./workspace.ts";

export { backupItems } from "./backup-snapshot.ts";

export type { BackupItem } from "./backup-snapshot.ts";

/**
 * `import backup`: a snapshot of the workspace's scheduled backups,
 * copied out of the bucket (`backups/<id>/` next to `backups/objects/`).
 * core.json goes back first (people, teams, addresses, SSO apps, webhooks,
 * branding), then each module's lines, each with the object it names
 * (`@open-workspace/core`, worker/backups/). What exists is left alone.
 */

/**
 * What a full restore needs, from an administrator: the workspace restores
 * each part only as far as the token reaches, as its admin API would
 * (people and their addresses, teams and theirs, webhooks, single sign-on
 * apps; roles and apps also need admin.access), and mail as far as its
 * own routes would let it be written (messages and settings into any
 * mailbox with admin.import_mail, settings with mail.organize, drafts with
 * mail.send, the workspace's blocked senders with admin.blocked_senders).
 */
const CORE_BACKUP_SCOPES = [
  "admin.workspace",
  "admin.people",
  "admin.teams",
  "admin.webhooks",
  "admin.apps",
  "admin.access",
  "offline_access",
];

const EMAIL_BACKUP_SCOPES = [
  "admin.import_mail",
  "admin.blocked_senders",
  "mail.organize",
  "mail.send",
];

export const BACKUP_SCOPES = [...CORE_BACKUP_SCOPES, ...EMAIL_BACKUP_SCOPES];

const restoreAnswer = z.discriminatedUnion("status", [
  z.object({ status: z.enum(["restored", "exists"]) }),
  z.object({ status: z.literal("skipped"), reason: z.string() }),
]);

/** Sends one line to its module, as `runResumable` sends each. */
async function restoreLine(workspace: Workspace, line: BackupLine) {
  const path = `/api/admin/backups/restore/${encodeURIComponent(line.module)}?folder=${encodeURIComponent(line.folder)}`;

  for (const part of line.parts) {
    const name = basename(part);
    const data = readBackupObject(dirname(part), name);

    if (!data.bytes) return { skipped: data.problem ?? "damaged" };

    // oxlint-disable-next-line eslint/no-await-in-loop -- one file part in memory per concurrent restore
    const answer = await workspace.json(path, restoreAnswer, {
      method: "POST",
      raw: restoreBody(
        JSON.stringify({ kind: "backup-part", object: name }),
        data.bytes
      ),
    });

    if (answer.status === "skipped") {
      return { skipped: answer.reason };
    }
  }

  const answer = await workspace.json(path, restoreAnswer, {
    method: "POST",
    raw: line.body,
  });

  // A line the workspace skipped (its address is missing, say) is not
  // done: it is sent again once that changes.
  return answer.status === "skipped"
    ? { skipped: answer.reason }
    : { done: answer.status };
}

const coreAnswer = z.object({
  restored: z.record(z.string(), z.union([z.number(), z.boolean()])),
  /** What the workspace left out, and why. */
  skipped: z.array(z.string()),
  clientsNeedingSecret: z.array(z.string()),
});

export async function backupCommand(args: string[], deps: CliDeps) {
  const { values, positionals } = parseCliArgs({
    args,
    allowPositionals: true,
    options: { ...commonOptions, partial: { type: "boolean" } },
  });

  if (values.help) {
    console.log(`bunx @open-workspace/create import backup <backups/<id>>

  Restores a snapshot of the workspace's backups: people (invited again),
  teams, addresses, SSO apps, webhooks and branding that are missing, then
  each module's data, such as mail each address is missing.
  --partial     restore available data from an incomplete or damaged snapshot
  --concurrency, --state-dir, --dry-run as for mbox`);

    return 0;
  }

  const [snapshot] = positionals;

  if (!snapshot || !existsSync(join(snapshot, "core.json"))) {
    throw new UsageError("Name a snapshot folder, the one with core.json");
  }

  const raw: unknown = JSON.parse(
    readFileSync(join(snapshot, "core.json"), "utf-8")
  );

  const core = coreBackupSchema.safeParse(raw);

  if (!core.success) {
    if (core.error.issues.some((issue) => issue.path[0] === "version")) {
      throw new UsageError(
        "Unsupported snapshot format. Restore this snapshot with its matching OpenWorkspace release."
      );
    }

    throw new UsageError(`Invalid core.json: ${z.prettifyError(core.error)}`);
  }

  // complete.json is written last: without it the snapshot was still being
  // written (or failed) when it was copied, and may lack part of the data.
  const manifestPath = join(snapshot, "complete.json");

  const manifest = existsSync(manifestPath)
    ? z
        .object({
          id: z.string().min(1),
          items: z.number().int().nonnegative(),
          errors: z.array(z.string()),
        })
        .parse(JSON.parse(readFileSync(manifestPath, "utf-8")))
    : null;

  const log = deps.log ?? ((message: string) => console.error(message));

  const problem = manifest
    ? manifest.errors.length > 0
      ? `This snapshot recorded ${manifest.errors.length} backup error(s)`
      : null
    : "This snapshot is incomplete (no complete.json)";

  if (problem) {
    for (const reason of manifest?.errors ?? []) log(reason);

    if (!values.partial) {
      throw new UsageError(
        `${problem}: pick an earlier snapshot, or pass --partial to restore what it has`
      );
    }

    log(`${problem}. Restoring available data only.`);
  }

  const inspection = inspectSnapshot(snapshot, manifest?.items, log);

  if (values["dry-run"]) {
    for (const [key, count] of inspection.counts) log(`${key}: ${count} lines`);
  }

  if (inspection.incomplete && !values.partial) {
    throw new UsageError(
      "Copy the missing or damaged records again, or use --partial to restore available records."
    );
  }

  if (values["dry-run"]) return inspection.incomplete ? 1 : 0;

  const snapshotKey = manifest?.id ?? `partial:${snapshot}`;

  const workspace = await connect(
    values,
    CORE_BACKUP_SCOPES,
    deps,
    EMAIL_BACKUP_SCOPES
  );

  const { restored, skipped, clientsNeedingSecret } = await workspace.json(
    "/api/admin/backups/restore",
    coreAnswer,
    {
      method: "POST",
      body: core.data,
    }
  );

  log(
    `Workspace: ${Object.entries(restored)
      .map(([kind, count]) => `${kind} ${String(count)}`)
      .join(", ")} restored (people are invited again)`
  );

  for (const reason of skipped) log(`Workspace: skipped ${reason}`);

  for (const name of clientsNeedingSecret) {
    log(
      `OIDC app "${name}" is disabled. Rotate its client secret and configure it in the app before enabling sign-in.`
    );
  }

  const state = new ResumeState(
    values["state-dir"] ?? ".openworkspace-import",
    `restore-in-progress-${sha256(JSON.stringify([workspace.origin, snapshotKey]))}`
  );

  const stats = await reportedRun({
    deps,
    label: "Lines",
    outcomes: { restored: "restored", exists: "already there" },
    state,
    run: (onProgress) =>
      runResumable<BackupLine>({
        // Each part is checked again on the bytes actually sent by restoreLine.
        items: backupItems(snapshot, values.partial ? null : undefined, false),
        state,
        concurrency: concurrency(values),
        exclusive: (line) => !("skipped" in line) && line.ordered,
        size: (line) => line.bytes,
        send: (line) => restoreLine(workspace, line),
        onProgress,
      }),
  });

  const incomplete =
    inspection.incomplete ||
    skipped.length > 0 ||
    stats.failed > 0 ||
    stats.skipped.size > 0;

  // A later restore of the same snapshot must check what the workspace still has.
  if (!incomplete) state.clearProgress();

  return incomplete ? 1 : 0;
}
