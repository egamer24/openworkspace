import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";

import { forEachConcurrent } from "./concurrency.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./protocol.ts";
import type { ImportItem, SkippedItem } from "./protocol.ts";
import { failureKind, sendWithRetry } from "./workspace.ts";
import type { Workspace } from "./workspace.ts";

/**
 * What a run already did, so it can resume: one file of the source ids
 * the workspace has (appended as each lands: stored now or before) and
 * one of failures, per import job. Only those are done; anything else
 * (failed, or skipped by the source or the workspace) is tried again on
 * the next run.
 */
export class ResumeState {
  private readonly done = new Set<string>();
  private readonly donePath: string;
  private readonly failedPath: string;

  constructor(directory: string, job: string) {
    mkdirSync(directory, { recursive: true });
    const name = job.replaceAll(/[^a-zA-Z0-9._@-]+/gu, "_").slice(0, 120);
    this.donePath = join(directory, `${name}.done`);
    this.failedPath = join(directory, `${name}.failed.jsonl`);

    if (existsSync(this.donePath)) {
      for (const line of readFileSync(this.donePath, "utf-8").split("\n")) {
        if (line) this.done.add(line);
      }
    }
  }

  get size() {
    return this.done.size;
  }

  has(sourceId: string) {
    return this.done.has(sourceId);
  }

  add(sourceId: string) {
    if (this.done.has(sourceId)) return;
    this.done.add(sourceId);
    appendFileSync(this.donePath, `${sourceId}\n`);
  }

  fail(sourceId: string, reason: string) {
    appendFileSync(
      this.failedPath,
      `${JSON.stringify({ sourceId, reason, at: new Date().toISOString() })}\n`
    );
  }

  clearProgress() {
    rmSync(this.donePath, { force: true });
    this.done.clear();
  }

  get failuresPath() {
    return this.failedPath;
  }
}

/** What a resumable run did; `progressLine` reports it. */
export type RunStats = {
  /** Items the source has, when it was counted first. */
  total: number | null;
  seen: number;
  /** Items that landed, by kind (imported, duplicate; restored, exists). */
  done: Record<string, number>;
  /** Done by an earlier run. */
  resumed: number;
  /** Skipped by the source or the workspace, by reason; tried again next run. */
  skipped: Map<string, number>;
  failed: number;
  bytes: number;
};

/** What sending one item came to: landed as a kind, skipped, or failed for this item alone. */
export type SendOutcome =
  | { done: string }
  | { skipped: string }
  | { failed: string };

export type RunOptions<T extends { sourceId: string }> = {
  items: AsyncIterable<T | SkippedItem> | Iterable<T | SkippedItem>;
  state: ResumeState;
  /** Requests in flight. */
  concurrency: number;
  exclusive?: (item: T | SkippedItem) => boolean;
  total?: number | null;
  /** Sends one item; a failure that may pass is tried again (`sendWithRetry`). */
  send: (item: T) => Promise<SendOutcome>;
  /** The bytes an item sends, for the progress line. */
  size?: (item: T) => number;
  retries?: number;
  /** Delay before retry `attempt` (from 1); tests make it short. */
  backoff?: (attempt: number) => number;
  onProgress?: (stats: RunStats) => void;
};

/**
 * The one resumable run every import and restore makes: each item not done
 * before is sent with bounded concurrency, failures that may pass are
 * retried, and only what landed is recorded as done. A fatal failure ends
 * the run.
 */
export async function runResumable<T extends { sourceId: string }>(
  options: RunOptions<T>
) {
  const stats: RunStats = {
    total: options.total ?? null,
    seen: 0,
    done: {},
    resumed: 0,
    skipped: new Map(),
    failed: 0,
    bytes: 0,
  };

  const skip = (reason: string) =>
    stats.skipped.set(reason, (stats.skipped.get(reason) ?? 0) + 1);

  const fail = (sourceId: string, reason: string) => {
    stats.failed += 1;
    options.state.fail(sourceId, reason);
  };

  const handle = async (item: T | SkippedItem) => {
    stats.seen += 1;

    if (options.state.has(item.sourceId)) {
      stats.resumed += 1;

      return;
    }

    if ("skipped" in item) {
      skip(item.skipped);

      return;
    }

    try {
      const outcome = await sendWithRetry(() => options.send(item), {
        retries: options.retries,
        backoff: options.backoff,
      });

      if ("skipped" in outcome) {
        skip(outcome.skipped);

        return;
      }

      if ("failed" in outcome) {
        fail(item.sourceId, outcome.failed);

        return;
      }

      stats.done[outcome.done] = (stats.done[outcome.done] ?? 0) + 1;
      stats.bytes += options.size?.(item) ?? 0;
      options.state.add(item.sourceId);
    } catch (error) {
      if (failureKind(error) === "fatal") throw error;

      fail(
        item.sourceId,
        error instanceof Error ? error.message : String(error)
      );
    }
  };

  await forEachConcurrent(
    options.items,
    options.concurrency,
    async (item) => {
      try {
        await handle(item);
      } finally {
        options.onProgress?.(stats);
      }
    },
    options.exclusive
  );

  return stats;
}

/** What the uploader needs from the workspace; tests give a stand-in. */
export type ImportDestination = Pick<
  Workspace,
  "importMessage" | "finishImport"
>;

export type UploadOptions = Omit<RunOptions<ImportItem>, "send" | "size"> & {
  workspace: ImportDestination;
  mailboxId: string;
};

/** How the progress line names what an upload did. */
export const UPLOAD_OUTCOMES = {
  imported: "imported",
  // Its label could not become a folder (the folder limit, or a system
  // folder's name).
  importedWithoutFolder: "imported without their folder",
  duplicate: "already there",
};

/**
 * Uploads every message into one mailbox (`runResumable`), then announces
 * the batch to the mailbox.
 */
export async function upload(options: UploadOptions) {
  const stats = await runResumable({
    ...options,
    size: (item) => item.raw.byteLength,
    send: async (item) => {
      if (item.raw.byteLength > MAX_IMPORT_MESSAGE_BYTES) {
        return {
          failed: `Larger than ${MAX_IMPORT_MESSAGE_BYTES / 1024 / 1024} MiB`,
        };
      }

      const result = await options.workspace.importMessage(
        options.mailboxId,
        item
      );

      if (result.status === "duplicate") return { done: "duplicate" };

      return {
        done: result.folderSkipped ? "importedWithoutFolder" : "imported",
      };
    },
  });

  await options.workspace.finishImport(options.mailboxId);

  return stats;
}

function sum(values: Iterable<number>) {
  let total = 0;

  for (const value of values) total += value;

  return total;
}

/**
 * A one-line progress report for a terminal; `outcomes` names each kind
 * of item that landed, the first always shown.
 */
export function progressLine(
  label: string,
  stats: RunStats,
  outcomes: Record<string, string>
) {
  const skipped = sum(stats.skipped.values());

  const done =
    sum(Object.values(stats.done)) + stats.resumed + skipped + stats.failed;

  const of = stats.total === null ? "" : `/${stats.total}`;

  const parts = Object.entries(outcomes).flatMap(([kind, name], index) => {
    const count = stats.done[kind] ?? 0;

    return count || index === 0 ? [`${count} ${name}`] : [];
  });

  if (stats.resumed) parts.push(`${stats.resumed} done before`);

  if (skipped) parts.push(`${skipped} skipped`);

  if (stats.failed) parts.push(`${stats.failed} failed`);

  return `${label}: ${done}${of} — ${parts.join(", ")} (${(stats.bytes / 1024 / 1024).toFixed(1)} MiB sent)`;
}
