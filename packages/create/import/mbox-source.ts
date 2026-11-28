import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import {
  folderName,
  gmailMessage,
  parseGmailLabelsHeader,
  ThreadFolders,
} from "./gmail.ts";
import type { GmailOptions } from "./gmail.ts";
import { header, headerText, parseHeaders, rootThreadKey } from "./headers.ts";
import type { HeaderFields } from "./headers.ts";
import { fromLineDate, readMbox } from "./mbox.ts";
import type { MboxMessage } from "./mbox.ts";
import type { ImportPreview } from "./preview.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./protocol.ts";
import type { ImportItem, Placement, SkippedItem } from "./protocol.ts";

/**
 * Mail from mbox files: a Google Takeout export (its X-Gmail-Labels and
 * X-GM-THRID headers give each message's place, read state and thread) or
 * any other mbox (one place for all of it, read state from Status).
 */

export type MboxSourceOptions = GmailOptions & {
  /** Labels to prefer as a thread's folder, in order. */
  folderPriority: string[];
  /** Places not to import (e.g. spam, trash). */
  skip: Set<Placement>;
  /** For mbox files without Gmail labels: where the mail goes, and in which folder. */
  placement: Placement;
  folder: string | null;
};

/** Files as given, *.mbox files in directories, and the mbox payload of Apple Mail packages. */
export function mboxFiles(paths: string[]) {
  const files: string[] = [];

  const walk = (path: string) => {
    if (statSync(path).isDirectory()) {
      for (const entry of readdirSync(path).sort()) walk(join(path, entry));
    } else if (
      path.toLowerCase().endsWith(".mbox") ||
      (basename(path) === "mbox" &&
        dirname(path).toLowerCase().endsWith(".mbox")) ||
      paths.includes(path)
    ) {
      files.push(path);
    }
  };

  for (const path of paths) walk(path);

  return files;
}

/**
 * The files' messages, one file after another.
 * @yields {MboxMessage} Each message of each file, in order.
 */
async function* messages(files: string[]) {
  for (const file of files) {
    const source = Bun.file(file);
    let found = false;

    // oxlint-disable-next-line eslint/no-await-in-loop -- finish each file before validating it
    for await (const message of readMbox(source.stream(), {
      maxBytes: MAX_IMPORT_MESSAGE_BYTES,
    })) {
      found = true;
      yield message;
    }

    if (!found && source.size > 0) {
      throw new Error(
        `No mbox messages found in ${file}. Pass an extracted mbox file.`
      );
    }
  }
}

function threadOf(fields: HeaderFields) {
  const gmailThread = header(fields, "x-gm-thrid");

  return gmailThread ? `gmail:${gmailThread}` : rootThreadKey(fields);
}

/** Scan before uploading so a Gmail thread can take its folder from a later file. */
export async function scanMbox(
  files: string[],
  options: MboxSourceOptions,
  preview?: ImportPreview
) {
  const threads = new ThreadFolders(options.folderPriority);
  const inboxByThread = new Map<string, number>();
  let count = 0;

  for await (const message of messages(files)) {
    count += 1;
    const item = messagePlan(message, options, threads);

    if (!preview) continue;
    preview.add(item);

    if (item.skipped === undefined && item.folderThread) {
      // Only the folder count has to wait for the rest of this thread's labels.
      const thread = item.folderThread;
      inboxByThread.set(thread, (inboxByThread.get(thread) ?? 0) + 1);
    }
  }

  for (const [thread, n] of inboxByThread) {
    preview?.addFolder(threads.folder(thread), n);
  }

  return { count, threads };
}

/** Thunderbird stores expunged messages until compaction; bit 0 is read, bit 3 is expunged. */
function thunderbirdStatus(fields: HeaderFields) {
  const status = header(fields, "x-mozilla-status");

  if (!status || !/^[0-9a-f]{4}$/iu.test(status)) return null;
  const flags = Number.parseInt(status, 16);

  return { seen: (flags & 1) !== 0, deleted: (flags & 8) !== 0 };
}

/** Read state from a Status header (R is read); mail without one is old, so read. */
function statusSeen(fields: HeaderFields) {
  const status = header(fields, "status");

  return status === undefined ? true : status.includes("R");
}

type PlannedMail = Omit<ImportItem, "raw" | "sourceId" | "receivedAt"> & {
  folderThread?: string;
};

function messagePlan(
  message: MboxMessage,
  options: MboxSourceOptions,
  collectLabels?: ThreadFolders
) {
  if (message.tooLarge) return { skipped: "too large" };

  const fields = parseHeaders(headerText(message.raw));
  const local = thunderbirdStatus(fields);

  if (local?.deleted) return { skipped: "deleted" };

  const thread = threadOf(fields);
  const labels = header(fields, "x-gmail-labels");

  if (labels === undefined) {
    if (options.skip.has(options.placement)) {
      return { skipped: options.placement };
    }

    return {
      placement: options.placement,
      folder: options.placement === "inbox" ? options.folder : null,
      seen: local?.seen ?? statusSeen(fields),
      thread,
    } satisfies PlannedMail;
  }

  const gmail = gmailMessage(parseGmailLabelsHeader(labels), options);

  if (thread) collectLabels?.add(thread, gmail.userLabels);

  if (gmail.skip) return { skipped: gmail.skip };

  if (options.skip.has(gmail.placement)) return { skipped: gmail.placement };

  const inbox = gmail.placement === "inbox";

  return {
    placement: gmail.placement,
    folder:
      inbox && !thread && gmail.userLabels[0]
        ? folderName(gmail.userLabels[0])
        : null,
    folderThread: inbox ? thread : undefined,
    seen: local?.seen ?? gmail.seen ?? true,
    thread,
    direction: gmail.sent ? "outgoing" : "incoming",
  } satisfies PlannedMail;
}

export function mboxItem(
  message: MboxMessage,
  options: MboxSourceOptions,
  threads: ThreadFolders
) {
  const item = messagePlan(message, options);

  const sourceId = message.tooLarge
    ? `mbox-large:${message.fromLine}:${message.size}`
    : `mbox:${new Bun.CryptoHasher("sha256").update(message.raw).digest("hex")}`;

  if (item.skipped !== undefined) {
    return { sourceId, skipped: item.skipped } satisfies SkippedItem;
  }

  const { folderThread, ...mail } = item;

  return {
    ...mail,
    folder: folderThread ? threads.folder(folderThread) : mail.folder,
    raw: message.raw,
    receivedAt: fromLineDate(message.fromLine),
    sourceId,
  } satisfies ImportItem;
}

export async function* mboxItems(
  files: string[],
  options: MboxSourceOptions,
  threads: ThreadFolders
) {
  for await (const message of messages(files)) {
    yield mboxItem(message, options, threads);
  }
}
