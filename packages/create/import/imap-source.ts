import type { FetchMessageObject, ImapFlow, ListResponse } from "imapflow";

import { gmailMessage, ThreadFolders } from "./gmail.ts";
import type { GmailOptions } from "./gmail.ts";
import { headerText, parseHeaders, rootThreadKey } from "./headers.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./protocol.ts";
import type { ImportItem, Placement, SkippedItem } from "./protocol.ts";

/**
 * Mail from an IMAP account. Gmail (X-GM-EXT-1) is read from "[Gmail]/All
 * Mail" alone, with its labels (X-GM-LABELS) and threads (X-GM-THRID): its
 * label folders hold the same messages again. Other servers are read folder
 * by folder, each placed by its special use (RFC 6154).
 */

export type ImapSourceOptions = GmailOptions & {
  folderPriority: string[];
  skip: Set<Placement>;
  /** Names the account in source ids (host and user), so two accounts never collide. */
  account: string;
  /** Has this source id been imported already? Its body is then not downloaded. */
  done: (sourceId: string) => boolean;
  /** Messages fetched per round trip. */
  batchSize?: number;
};

/** Where a folder's mail goes on a server without Gmail labels. */
export type FolderPlan = {
  path: string;
  placement: Placement;
  /** A custom folder, for mail placed in the Inbox. */
  folder: string | null;
  direction?: "incoming" | "outgoing";
};

/** Folders that hold copies or nothing to import: drafts, virtual views, and the all-mail view. */
const SKIPPED_USES = new Set(["\\Drafts", "\\All", "\\Flagged", "\\Important"]);

/**
 * Each selectable folder's place: Inbox, Sent (sent mail), Junk (Spam),
 * Trash, Archive, and other folders as Archive or their own folder
 * (`archivedLabels`). Nested names use "/".
 */
export function folderPlans(
  folders: Pick<ListResponse, "path" | "delimiter" | "flags" | "specialUse">[],
  options: GmailOptions
) {
  return folders.flatMap<FolderPlan>((folder) => {
    if (folder.flags?.has("\\Noselect") || folder.flags?.has("\\NonExistent")) {
      return [];
    }

    const use =
      folder.specialUse ??
      (folder.path.toUpperCase() === "INBOX" ? "\\Inbox" : undefined);

    if (use && SKIPPED_USES.has(use)) return [];

    switch (use) {
      case "\\Inbox": {
        // A self-addressed message also has a distinct outgoing copy in Sent.
        return [
          {
            path: folder.path,
            placement: "inbox",
            folder: null,
            direction: "incoming",
          },
        ];
      }

      case "\\Sent": {
        return [
          {
            path: folder.path,
            placement: "sent",
            folder: null,
            direction: "outgoing",
          },
        ];
      }

      case "\\Junk": {
        return [{ path: folder.path, placement: "spam", folder: null }];
      }

      case "\\Trash": {
        return [{ path: folder.path, placement: "trash", folder: null }];
      }

      case "\\Archive": {
        return [{ path: folder.path, placement: "archive", folder: null }];
      }

      default: {
        // Any other folder, special use or not: placed by `archivedLabels` below.
        break;
      }
    }

    const delimiter = folder.delimiter || "/";
    // Courier and Dovecot setups nest everything under INBOX.
    const parts = folder.path.split(delimiter);
    const [top = ""] = parts;

    if (parts.length > 1 && top.toUpperCase() === "INBOX") parts.shift();
    const name = parts.join("/").slice(0, 80);

    return [
      options.archivedLabels === "folder"
        ? { path: folder.path, placement: "inbox", folder: name }
        : { path: folder.path, placement: "archive", folder: null },
    ];
  });
}

function receivedAt(message: FetchMessageObject) {
  if (!message.internalDate) return undefined;
  const time = new Date(message.internalDate).getTime();

  return Number.isFinite(time) ? time : undefined;
}

function labelsOf(message: FetchMessageObject) {
  return [...(message.labels ?? [])];
}

type PlannedMessage = Omit<ImportItem, "raw">;

type Work = {
  uid: number;
  size?: number;
  item: PlannedMessage;
};

type MailboxPlan = {
  pending: Work[];
  skipped: SkippedItem[];
};

/** Bound a FETCH by both UID count and advertised bytes. Reserve a whole
 * batch for a message whose size the server omitted.
 * @yields {Work[]} Messages for one FETCH command.
 */
function* bodyBatches(work: Work[], maxCount: number) {
  let batch: Work[] = [];
  let bytes = 0;

  for (const entry of work) {
    const size = entry.size ?? MAX_IMPORT_MESSAGE_BYTES;

    if (
      batch.length &&
      (batch.length >= maxCount || bytes + size > MAX_IMPORT_MESSAGE_BYTES)
    ) {
      yield batch;
      batch = [];
      bytes = 0;
    }

    batch.push(entry);
    bytes += size;
  }

  if (batch.length) yield batch;
}

async function* fetchBodies(client: ImapFlow, work: Work[], batchSize: number) {
  for (const batch of bodyBatches(work, batchSize)) {
    const byUid = new Map(batch.map((entry) => [entry.uid, entry]));

    const messages = client.fetch(
      batch.map((entry) => entry.uid).join(","),
      { uid: true, source: true },
      { uid: true }
    );

    // oxlint-disable-next-line eslint/no-await-in-loop -- each FETCH must finish before the next command on this connection
    for await (const message of messages) {
      const entry = byUid.get(message.uid);
      const { source } = message;

      if (!entry || !source) continue;
      byUid.delete(message.uid);

      const raw =
        source.buffer instanceof ArrayBuffer
          ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
          : new Uint8Array(source);

      yield {
        ...entry.item,
        raw,
        thread:
          entry.item.thread ?? rootThreadKey(parseHeaders(headerText(raw))),
      };
    }

    // Gone since it was listed (expunged meanwhile).
    for (const entry of byUid.values()) {
      yield { sourceId: entry.item.sourceId, skipped: "gone" };
    }
  }
}

function flaggedSkip(meta: FetchMessageObject) {
  if (meta.flags?.has("\\Deleted")) return "deleted";

  if (meta.flags?.has("\\Draft")) return "draft";

  return null;
}

function planMessage(
  plan: MailboxPlan,
  meta: FetchMessageObject,
  item: PlannedMessage,
  options: ImapSourceOptions,
  labelSkip?: string | null
) {
  const reason =
    flaggedSkip(meta) ??
    (options.done(item.sourceId) ? "done" : null) ??
    ((meta.size ?? 0) > MAX_IMPORT_MESSAGE_BYTES ? "too large" : null) ??
    labelSkip ??
    (options.skip.has(item.placement) ? item.placement : null);

  if (reason) plan.skipped.push({ sourceId: item.sourceId, skipped: reason });
  else plan.pending.push({ uid: meta.uid, size: meta.size, item });
}

// A thread can acquire its folder from a later message, including a skipped one.
async function gmailPlan(
  client: ImapFlow,
  options: ImapSourceOptions,
  uidValidity: bigint
) {
  const threads = new ThreadFolders(options.folderPriority);
  const plan: MailboxPlan = { pending: [], skipped: [] };

  for await (const meta of client.fetch(
    "1:*",
    {
      uid: true,
      flags: true,
      labels: true,
      threadId: true,
      emailId: true,
      internalDate: true,
      size: true,
    },
    { uid: true }
  )) {
    const thread = meta.threadId ? `gmail:${meta.threadId}` : undefined;
    const gmail = gmailMessage(labelsOf(meta), options);

    if (thread && !flaggedSkip(meta)) threads.add(thread, gmail.userLabels);

    planMessage(
      plan,
      meta,
      {
        sourceId: `gmail:${meta.emailId ?? `${options.account}:${uidValidity}:${meta.uid}`}`,
        thread,
        placement: gmail.placement,
        folder:
          !thread && gmail.placement === "inbox"
            ? threads.folder("", gmail.userLabels)
            : null,
        direction: gmail.sent ? "outgoing" : "incoming",
        seen: meta.flags?.has("\\Seen") ?? false,
        receivedAt: receivedAt(meta),
      },
      options,
      gmail.skip
    );
  }

  for (const { item } of plan.pending) {
    if (item.placement === "inbox" && item.thread) {
      item.folder = threads.folder(item.thread);
    }
  }

  return plan;
}

async function folderPlan(
  client: ImapFlow,
  folder: FolderPlan,
  options: ImapSourceOptions,
  uidValidity: bigint
) {
  const plan: MailboxPlan = { pending: [], skipped: [] };

  for await (const meta of client.fetch(
    "1:*",
    { uid: true, flags: true, internalDate: true, size: true },
    { uid: true }
  )) {
    planMessage(
      plan,
      meta,
      {
        sourceId: `imap:${options.account}/${folder.path}/${uidValidity}/${meta.uid}`,
        placement: folder.placement,
        folder: folder.folder,
        direction: folder.direction,
        seen: meta.flags?.has("\\Seen") ?? false,
        receivedAt: receivedAt(meta),
      },
      options
    );
  }

  return plan;
}

type Selection = {
  path: string;
  plan: (validity: bigint) => Promise<MailboxPlan>;
};

// Keep metadata and bodies in the same selection: a UID may name a different
// message after the mailbox is recreated.
async function* readMailboxes<T>(
  client: ImapFlow,
  selections: Selection[],
  read: (pending: Work[]) => AsyncIterable<T> | Iterable<T>
) {
  for (const selection of selections) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one selected mailbox per IMAP connection
    const lock = await client.getMailboxLock(selection.path, {
      readOnly: true,
    });

    try {
      const { mailbox } = client;

      if (!mailbox || !mailbox.exists) continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- UIDs belong to this selection
      const plan = await selection.plan(mailbox.uidValidity);
      yield* plan.skipped;
      yield* read(plan.pending);
    } finally {
      lock.release();
    }
  }
}

/** The account's mail as import items, Gmail or not. */
export async function imapSource(client: ImapFlow, options: ImapSourceOptions) {
  const source = (
    gmail: boolean,
    total: number | null,
    selections: Selection[]
  ) => ({
    gmail,
    total,
    preview: readMailboxes(client, selections, (pending) =>
      pending.map(({ item }) => item)
    ),
    items: readMailboxes<ImportItem | SkippedItem>(
      client,
      selections,
      (pending) => fetchBodies(client, pending, options.batchSize ?? 50)
    ),
  });

  if (client.capabilities.has("X-GM-EXT-1")) {
    const allMail = (await client.list()).find(
      (folder) => folder.specialUse === "\\All"
    );

    if (!allMail) {
      throw new Error(
        'This Gmail account shows no All Mail folder over IMAP; turn on "Show in IMAP" for All Mail in Gmail\'s settings'
      );
    }

    const status = await client.status(allMail.path, { messages: true });

    return source(true, status ? (status.messages ?? null) : null, [
      {
        path: allMail.path,
        plan: (validity) => gmailPlan(client, options, validity),
      },
    ]);
  }

  const folders = await client.list({ statusQuery: { messages: true } });

  const plans = folderPlans(folders, options).filter(
    (plan) => !options.skip.has(plan.placement)
  );

  const counts = new Map(
    folders.map((folder) => [folder.path, folder.status?.messages])
  );

  let total: number | null = 0;

  for (const plan of plans) {
    const count = counts.get(plan.path);

    if (count === undefined) {
      total = null;
      break;
    }

    total += count;
  }

  return source(
    false,
    total,
    plans.map((folder) => ({
      path: folder.path,
      plan: (validity) => folderPlan(client, folder, options, validity),
    }))
  );
}
