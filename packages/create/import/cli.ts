import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { parseCliArgs } from "./args.ts";
import { parseCsv } from "./csv.ts";
import { mboxFiles, mboxItems, scanMbox } from "./mbox-source.ts";
import type { MboxSourceOptions } from "./mbox-source.ts";
import { OAuthSession, StaticToken } from "./oauth.ts";
import type { Fetch, TokenSource } from "./oauth.ts";
import { ImportPreview } from "./preview.ts";
import { MAIL_IMPORT_SCOPES, placementSchema } from "./protocol.ts";
import type {
  ImportItem,
  ImportTarget,
  Placement,
  SkippedItem,
} from "./protocol.ts";
import {
  progressLine,
  ResumeState,
  upload,
  UPLOAD_OUTCOMES,
} from "./uploader.ts";
import type { RunStats } from "./uploader.ts";
import { Workspace } from "./workspace.ts";

const USAGE = `Bring people, teams, SSO apps and mail into an OpenWorkspace.

  bunx @open-workspace/create import mbox <mbox file, Apple Mail package or export folder>... --into <mailbox>
  bunx @open-workspace/create import imap --host <host> --user <user> --into <mailbox>
  bunx @open-workspace/create import people --google-credentials <file.json> [--admin <email>]
  bunx @open-workspace/create import idp <entra|okta|keycloak|csv|saml> --help
  bunx @open-workspace/create import backup <backups/<id> folder>

Common options:
  --workspace <url>      The workspace, e.g. https://workspace.acme.com (or OPENWORKSPACE_URL)
  --into <mailbox>       Target mailbox: its address or id
  --map <file.csv>       Many sources at once: rows of "source,target" (imap: "user,target[,password]")
  --concurrency <n>      Uploads in flight per mailbox (default 2)
  --state-dir <dir>      Where resume state is kept (default .openworkspace-import)
  --dry-run              Read the source and print what would be imported
  --token <token>        An access token instead of signing in (or OPENWORKSPACE_TOKEN)
  --login                Sign in again even with a stored sign-in

mbox options:
  --skip <places>        Places not to import, e.g. spam,trash
  --archived-labels <archive|folder>
                         Gmail mail with your labels but not in the Inbox: Archive
                         (default; the label is lost) or the label's folder (in the Inbox)
  --folder-priority <labels>
                         Labels to prefer as a thread's folder, comma-separated
  --placement <inbox|archive>, --folder <name>
                         For mbox files without Gmail labels (default archive)

See https://openworkspace.dev/docs/migration for every source, what maps and what does not.`;

/** What the commands need from outside; tests replace them. */
export type CliDeps = {
  fetch?: Fetch;
  openBrowser?: (url: string) => void | Promise<void>;
  credentialsPath?: string | null;
  log?: (message: string) => void;
  /** Progress lines; a terminal rewrites one line. */
  progress?: (line: string) => void;
};

export const commonOptions = {
  workspace: { type: "string" },
  into: { type: "string" },
  map: { type: "string" },
  concurrency: { type: "string" },
  "state-dir": { type: "string" },
  "dry-run": { type: "boolean" },
  token: { type: "string" },
  login: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export type CommonValues = {
  workspace?: string;
  into?: string;
  map?: string;
  concurrency?: string;
  "state-dir"?: string;
  "dry-run"?: boolean;
  token?: string;
  login?: boolean;
};

export class UsageError extends Error {}

function required<T>(value: T | undefined, message: string) {
  if (value === undefined || value === "") throw new UsageError(message);

  return value;
}

/** Signs in (or uses a given token) and returns the workspace's API. */
export async function connect(
  values: CommonValues,
  scopes: string[],
  deps: CliDeps,
  optionalScopes?: string[]
) {
  const url = required(
    values.workspace ?? process.env.OPENWORKSPACE_URL,
    "Pass --workspace https://your-workspace"
  );

  const token = values.token ?? process.env.OPENWORKSPACE_TOKEN;

  const auth: TokenSource = token
    ? new StaticToken(token)
    : await OAuthSession.login({
        workspace: url,
        scopes,
        optionalScopes,
        fetch: deps.fetch,
        openBrowser: deps.openBrowser,
        credentialsPath: deps.credentialsPath,
        fresh: values.login,
        log: deps.log,
      });

  return new Workspace(url, auth, deps.fetch);
}

/** One source and the mailbox it goes into (and, for IMAP, the account's password). */
export type Job = { source: string; target: string; password?: string };

/** Source → target pairs from --map, or the one source with --into. */
export function jobs(values: CommonValues, sources: string[]) {
  if (values.map) {
    const rows = parseCsv(readFileSync(values.map, "utf-8"));

    return rows.flatMap((row, index) => {
      const [source = "", target = "", password] = row;

      // A header row ("source,target") is allowed.
      if (index === 0 && /^(source|path|user)$/iu.test(source)) return [];

      if (!source || !target) {
        throw new UsageError(
          `Row ${index + 1} of ${values.map} needs a source and a target`
        );
      }

      const job: Job = { source, target };

      if (password) job.password = password;

      return [job];
    });
  }

  const into = required(
    values.into,
    "Pass --into <mailbox address or id>, or --map"
  );

  if (!sources.length) throw new UsageError("Name the source to import");

  return [{ source: sources.join("\u0000"), target: into }];
}

function progressPrinter(deps: CliDeps) {
  if (deps.progress) return deps.progress;

  if (process.stderr.isTTY) {
    return (line: string) => process.stderr.write(`\r\u001B[2K${line}`);
  }

  let last = 0;

  return (line: string) => {
    if (Date.now() - last < 5000) return;
    last = Date.now();
    console.error(line);
  };
}

/** Requests in flight: --concurrency, 2 by default. */
export function concurrency(values: CommonValues) {
  return Math.max(1, Number(values.concurrency ?? 2) || 2);
}

/**
 * Runs a resumable run (`runResumable`) with a progress line, then reports
 * what it did, each reason for skipping, and where its failures are.
 */
export async function reportedRun(input: {
  deps: CliDeps;
  label: string;
  outcomes: Record<string, string>;
  state: ResumeState;
  run: (onProgress: (stats: RunStats) => void) => Promise<RunStats>;
}) {
  const log = input.deps.log ?? ((message: string) => console.error(message));
  const print = progressPrinter(input.deps);

  const stats = await input.run((current) =>
    print(progressLine(input.label, current, input.outcomes))
  );

  if (process.stderr.isTTY && !input.deps.progress) process.stderr.write("\n");
  log(progressLine(input.label, stats, input.outcomes));

  for (const [reason, count] of stats.skipped) {
    log(`  skipped (${reason}): ${count}`);
  }

  if (stats.failed) {
    log(
      `  ${stats.failed} failed; see ${input.state.failuresPath}. Run the same command again to retry them.`
    );
  }

  return stats;
}

/** The source reader and uploader share the same mailbox and resume state. */
export async function prepareImportJob(
  workspace: Workspace,
  target: string,
  job: string,
  directory = ".openworkspace-import"
) {
  const mailbox = await workspace.importTarget(target);

  const state = new ResumeState(
    directory,
    `${new URL(workspace.origin).host}-${mailbox.id}-${job}`
  );

  return { workspace, mailbox, state };
}

/** Uploads one source's items into one mailbox and reports the outcome. */
export async function runJob(input: {
  workspace: Workspace;
  mailbox: ImportTarget;
  state: ResumeState;
  label: string;
  items: AsyncIterable<ImportItem | SkippedItem>;
  total: number | null;
  values: CommonValues;
  deps: CliDeps;
}) {
  const log = input.deps.log ?? ((message: string) => console.error(message));
  const { mailbox, state } = input;

  const stats = await reportedRun({
    deps: input.deps,
    label: `${input.label} → ${mailbox.address}`,
    outcomes: UPLOAD_OUTCOMES,
    state,
    run: (onProgress) =>
      upload({
        workspace: input.workspace,
        mailboxId: mailbox.id,
        items: input.items,
        state,
        concurrency: concurrency(input.values),
        total: input.total,
        onProgress,
      }),
  });

  const withoutFolder = stats.done.importedWithoutFolder;

  if (withoutFolder) {
    log(
      `  ${withoutFolder} messages kept no folder (a mailbox has at most 100, and system folder names are taken).`
    );
  }

  return stats;
}

/** --skip: comma-separated places. */
export function placementList(value: string | undefined) {
  const list = new Set<Placement>();

  for (const name of (value ?? "").split(",")) {
    const item = name.trim().toLowerCase();

    if (!item) continue;
    const place = placementSchema.safeParse(item);

    if (!place.success) throw new UsageError(`Unknown place: ${item}`);
    list.add(place.data);
  }

  return list;
}

export async function mboxCommand(args: string[], deps: CliDeps) {
  const { values, positionals } = parseCliArgs({
    args,
    allowPositionals: true,
    options: {
      ...commonOptions,
      skip: { type: "string" },
      "archived-labels": { type: "string" },
      "folder-priority": { type: "string" },
      placement: { type: "string" },
      folder: { type: "string" },
    },
  });

  if (values.help) {
    console.log(USAGE);

    return 0;
  }

  const archivedLabels = values["archived-labels"] ?? "archive";

  if (archivedLabels !== "archive" && archivedLabels !== "folder") {
    throw new UsageError("--archived-labels is archive or folder");
  }

  const parsedPlacement = placementSchema.safeParse(
    values.placement ?? "archive"
  );

  if (!parsedPlacement.success) {
    throw new UsageError(`Unknown --placement: ${values.placement}`);
  }

  const placement = parsedPlacement.data;

  const options: MboxSourceOptions = {
    archivedLabels,
    folderPriority: (values["folder-priority"] ?? "")
      .split(",")
      .map((label) => label.trim())
      .filter(Boolean),
    skip: placementList(values.skip),
    placement,
    folder: values.folder ?? null,
  };

  const log = deps.log ?? ((message: string) => console.error(message));

  const pairs = jobs(values, positionals).map(({ source, target }) => {
    const files = mboxFiles(source.split("\u0000"));

    if (!files.length) throw new UsageError(`No mbox files in ${source}`);
    const archive = files.find((file) => /\.(?:zip|tgz|gz)$/iu.test(file));

    if (archive) {
      throw new UsageError(
        `Extract ${archive} first, then pass the .mbox file or the extracted Takeout/Mail folder.`
      );
    }

    return { files, target };
  });

  const workspace = values["dry-run"]
    ? null
    : await connect(values, MAIL_IMPORT_SCOPES, deps);

  const results: RunStats[] = [];

  const mboxJob = async ({ files, target }: (typeof pairs)[number]) => {
    log(
      `Reading ${files.length === 1 ? files[0] : `${files.length} mbox files`}…`
    );
    const [only] = files;

    const label =
      files.length === 1 && only
        ? basename(only)
        : `${files.length} mbox files`;

    if (!workspace) {
      const preview = new ImportPreview();
      await scanMbox(files, options, preview);
      preview.print(log, `${label} → ${target}`);

      return;
    }

    const scan = await scanMbox(files, options);

    const job = `mbox-${new Bun.CryptoHasher("sha256").update(files.join("\n")).digest("hex").slice(0, 12)}`;

    const destination = await prepareImportJob(
      workspace,
      target,
      job,
      values["state-dir"]
    );

    results.push(
      await runJob({
        ...destination,
        label,
        items: mboxItems(files, options, scan.threads),
        total: scan.count,
        values,
        deps,
      })
    );
  };

  for (const job of pairs) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one mailbox at a time: each job reports on the one progress line, and a failure stops the jobs after it
    await mboxJob(job);
  }

  return results.some((stats) => stats.failed) ? 1 : 0;
}

type Command = (args: string[], deps: CliDeps) => Promise<number>;

/** Each source's command; the IMAP and directory ones load their dependencies only when used. */
const commands = new Map<string, () => Promise<Command>>([
  ["idp", () => import("./idp/command.ts").then((module) => module.idpCommand)],
  ["mbox", () => Promise.resolve(mboxCommand)],
  ["takeout", () => Promise.resolve(mboxCommand)],
  [
    "imap",
    () => import("./imap-command.ts").then((module) => module.imapCommand),
  ],
  [
    "backup",
    () => import("./backup-source.ts").then((module) => module.backupCommand),
  ],
  [
    "people",
    () =>
      import("./directory/command.ts").then((module) => module.peopleCommand),
  ],
]);

export async function main(args: string[], deps: CliDeps = {}) {
  const [name, ...rest] = args;

  if (!name || name === "--help" || name === "-h" || name === "help") {
    console.log(USAGE);

    return name ? 0 : 1;
  }

  const command = commands.get(name);

  if (!command) {
    console.error(`Unknown import source: ${name}\n\n${USAGE}`);

    return 1;
  }

  try {
    return await (
      await command()
    )(rest, deps);
  } catch (error) {
    if (
      error instanceof UsageError ||
      (error instanceof Error &&
        error.name === "TypeError" &&
        /option|argument/iu.test(error.message))
    ) {
      console.error(`${error.message}\n\nRun with --help for usage.`);

      return 1;
    }

    console.error(error instanceof Error ? error.message : error);

    return 1;
  }
}
