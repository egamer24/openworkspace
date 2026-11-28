import type {
  InfiniteData,
  Query,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import { z } from "zod";

import {
  conversationFolder,
  DRAFTS_FOLDER_ID,
} from "../../shared/folder-order";
import type { MailboxState } from "../../shared/mail";
import { newerThan } from "./conversation-order";
import type { ConversationSummary, Mailbox, MailFolder } from "./types";

/**
 * Mail data in React Query carries the mailbox change counter it reflects
 * (`version`, per page for paged lists). The realtime socket announces the
 * mailbox's current counter when it opens and after every change, and only
 * data older than that is refetched.
 */

type Versioned = { version: number };

type MailboxesData = { mailboxes: (Mailbox & Versioned)[] };

type FoldersData = Versioned & { folders: MailFolder[] };

type Paged<T> = InfiniteData<T & Versioned, unknown>;

/** The query groups that hold one mailbox's data, by the first key part. */
const MAILBOX_GROUPS = ["folders", "conversations", "conversation"] as const;

/** A key of one mailbox's query: its group, then the mailbox id. */
const mailboxQueryKey = z
  .tuple([z.enum(MAILBOX_GROUPS), z.string()])
  .rest(z.unknown());

// The versions mail queries' data carries (see `Versioned` above).
const mailboxesVersions = z.object({
  mailboxes: z.array(
    z.object({ id: z.string(), version: z.number().optional() })
  ),
});

const folderVersion = z.object({ version: z.number() });

const pagesVersions = z.object({
  pages: z.array(z.object({ version: z.number() })),
});

/** How long a change of this person's waits for its realtime echo before the mailbox is read again anyway. */
const ECHO_WAIT_MS = 3000;

type MailRefreshState = {
  timer: ReturnType<typeof setTimeout> | null;
  /** Mailboxes whose data is refreshed regardless of versions. */
  forced: Set<string>;
  /** Mailboxes to compare with their announced version. */
  checked: Set<string>;
  /** The highest version the server announced per mailbox. */
  announced: Map<string, number>;
  /** Queries already refetched for an announced version, so a refetch that comes back older does not loop. */
  refetchedFor: Map<string, number>;
  /** Own changes answered before their echo: the mailbox is read again if none comes. */
  echoWaits: Map<string, ReturnType<typeof setTimeout>>;
};

const refreshStates = new WeakMap<QueryClient, MailRefreshState>();

function refreshState(client: QueryClient) {
  let state = refreshStates.get(client);

  if (!state) {
    state = {
      timer: null,
      forced: new Set(),
      checked: new Set(),
      announced: new Map(),
      refetchedFor: new Map(),
      echoWaits: new Map(),
    };
    refreshStates.set(client, state);
  }

  return state;
}

/**
 * The mutation key of this person's changes of a mailbox that the cache
 * shows at once (`beginOwnChange`).
 */
export const ownChangeKey = (mailboxId: string | undefined) =>
  ["mail", mailboxId] as const;

/** The oldest version a query's data reflects for `mailboxId`; undefined without data. */
function queryVersion(query: Query, mailboxId: string) {
  const [group] = query.queryKey;
  const { data } = query.state;

  if (!data) return undefined;

  if (group === "mailboxes") {
    const parsed = mailboxesVersions.safeParse(data);

    return parsed.success
      ? parsed.data.mailboxes.find((mailbox) => mailbox.id === mailboxId)
          ?.version
      : undefined;
  }

  if (group === "folders") {
    const parsed = folderVersion.safeParse(data);

    return parsed.success ? parsed.data.version : undefined;
  }

  const parsed = pagesVersions.safeParse(data);

  if (!parsed.success || !parsed.data.pages.length) return undefined;

  return Math.min(...parsed.data.pages.map((page) => page.version));
}

function mailboxQueries(client: QueryClient, mailboxId: string) {
  return [
    ...client.getQueryCache().findAll({ queryKey: ["mailboxes"] }),
    ...MAILBOX_GROUPS.flatMap((group) =>
      client.getQueryCache().findAll({ queryKey: [group, mailboxId] })
    ),
  ];
}

async function refreshMailboxQueries(
  client: QueryClient,
  state: MailRefreshState,
  forced: string[],
  checked: string[]
) {
  const work: Promise<unknown>[] = [];

  if (forced.length) {
    work.push(client.invalidateQueries({ queryKey: ["mailboxes"] }));
  }

  for (const mailboxId of forced) {
    for (const group of MAILBOX_GROUPS) {
      work.push(client.invalidateQueries({ queryKey: [group, mailboxId] }));
    }
  }

  const stale = new Map<string, QueryKey>();

  for (const mailboxId of checked) {
    const announced = state.announced.get(mailboxId);

    if (announced === undefined) continue;

    for (const query of mailboxQueries(client, mailboxId)) {
      const version = queryVersion(query, mailboxId);

      if (version === undefined || version >= announced) continue;

      const refreshKey = `${mailboxId}\0${query.queryHash}`;

      if ((state.refetchedFor.get(refreshKey) ?? -1) >= announced) {
        continue;
      }

      state.refetchedFor.set(refreshKey, announced);
      stale.set(query.queryHash, query.queryKey);
    }
  }

  for (const queryKey of stale.values()) {
    work.push(client.invalidateQueries({ queryKey, exact: true }));
  }

  const results = await Promise.allSettled(work);

  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []
  );

  if (failures.length) {
    throw new AggregateError(failures, "Could not refresh mail data");
  }
}

/**
 * Reads mailboxes again shortly. A mailbox with an own change in flight
 * waits until the last one settles (`ownChangeSettled`): data read
 * meanwhile could predate the change and bring a row it took away back for
 * a moment. A refresh while another one reads cancels that read
 * (`invalidateQueries` refetches with `cancelRefetch`), so an older
 * response never overwrites a newer one.
 */
function schedule(client: QueryClient, state: MailRefreshState) {
  if (state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;

    const ready = (mailboxId: string) =>
      !client.isMutating({ mutationKey: ownChangeKey(mailboxId) });

    const forced = [...state.forced].filter(ready);

    const checked = [...state.checked].filter(
      (mailboxId) => ready(mailboxId) && !state.forced.has(mailboxId)
    );

    for (const mailboxId of forced) state.forced.delete(mailboxId);

    for (const mailboxId of checked) state.checked.delete(mailboxId);

    if (!forced.length && !checked.length) return;

    void refreshMailboxQueries(client, state, forced, checked).catch(
      (error) => {
        console.error("Could not refresh mail data", error);
      }
    );
  }, 100);
}

/**
 * Follows a change of a mailbox that has no optimistic form here (a sent
 * message, a draft, a folder renamed): all of its mail data is read again
 * shortly. A bare invalidation of some queries would leave others (counts,
 * a list nobody shows now) behind.
 */
export function applyMailboxChange(client: QueryClient, mailboxId: string) {
  const state = refreshState(client);
  state.forced.add(mailboxId);
  schedule(client, state);
}

/** The server announced `version` for a mailbox: refetch what is older. */
export function noteMailboxVersion(
  client: QueryClient,
  mailboxId: string,
  version: number
) {
  const state = refreshState(client);
  const known = state.announced.get(mailboxId);

  // Something changed since an own change was answered: its echo, or a
  // later change, whose check reads the mailbox after it anyway.
  if (known === undefined || version > known) {
    clearTimeout(state.echoWaits.get(mailboxId));
    state.echoWaits.delete(mailboxId);
  }

  state.announced.set(mailboxId, Math.max(known ?? -1, version));
  state.checked.add(mailboxId);
  schedule(client, state);
}

/**
 * Checks data that arrives after an announcement, e.g. a request that was in
 * flight when the socket opened and read the mailbox before a change.
 */
export function watchMailboxVersions(client: QueryClient) {
  return client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success") return;
    const [group] = event.query.queryKey;
    const state = refreshStates.get(client);

    if (!state?.announced.size) return;
    const mailboxKey = mailboxQueryKey.safeParse(event.query.queryKey);

    const mailboxIds =
      group === "mailboxes"
        ? [...state.announced.keys()]
        : mailboxKey.success
          ? [mailboxKey.data[1]]
          : [];

    let pending = false;

    for (const id of mailboxIds) {
      const announced = state.announced.get(id);
      const version = queryVersion(event.query, id);

      if (
        announced !== undefined &&
        version !== undefined &&
        version < announced
      ) {
        state.checked.add(id);
        pending = true;
      }
    }

    if (pending) schedule(client, state);
  });
}

type ConversationPage = Versioned & {
  mailboxState: MailboxState;
  folderId: string | null;
  hasIncoming: boolean;
  hasOutgoing: boolean;
  unreadCount: number;
  nextCursor: string | null;
  messages: {
    id: string;
    direction: string;
    isRead: boolean;
    viewedBy: { userId: string; name: string; readAt: string }[];
  }[];
};

type ConversationListPage = Versioned & {
  conversations: ConversationSummary[];
  nextCursor: string | null;
};

type ConversationUpdate = {
  mailboxState?: MailboxState;
  folderId?: string | null;
};

type Reader = { userId: string; name: string };

/**
 * A change this person makes to conversations, as the cache shows it the
 * moment they make it (`beginOwnChange`):
 * - `move`: out of `sourceFolderId` (where they were acted on) by `update`,
 *   as the bulk update does; into Spam is Report spam, out of it Not spam;
 * - `delete`: deleted for good;
 * - `empty`: everything in Trash or Spam deleted for good;
 * - `read`: whole conversations read or unread;
 * - `message-read`: one message read or unread (opening it reads it).
 */
export type OwnChange =
  | {
      type: "move";
      sourceFolderId: string;
      conversationIds: readonly string[];
      update: ConversationUpdate;
      undoSnapshot?: UndoSnapshot;
    }
  | { type: "delete"; conversationIds: readonly string[] }
  | { type: "empty"; folder: "trash" | "spam" }
  | {
      type: "read";
      sourceFolderId: string;
      conversationIds: readonly string[];
      isRead: boolean;
      reader?: Reader;
    }
  | {
      type: "message-read";
      conversationId: string;
      messageId: string;
      isRead: boolean;
      reader?: Reader;
    };

export type UndoSnapshot = ReadonlyMap<string, ConversationSummary>;

/**
 * What the cache knows of where a conversation is; a field it can't tell
 * is undefined, and so is whether a folder lists it (`lists`).
 */
type Place = {
  mailboxState?: MailboxState;
  folderId?: string | null;
  hasIncoming?: boolean;
  hasOutgoing?: boolean;
  /** Deleted for good. */
  gone?: boolean;
  /** Listed in Sent, so not in Trash, whatever its state. */
  inSent?: boolean;
};

type Maybe = boolean | undefined;

function all(...values: Maybe[]) {
  if (values.includes(false)) return false;

  return values.includes(undefined) ? undefined : true;
}

function is<T>(value: T | undefined, expected: T) {
  return value === undefined ? undefined : value === expected;
}

type FolderKind = Pick<MailFolder, "id" | "kind" | "systemType">;

const SYSTEM_FOLDERS: readonly NonNullable<MailFolder["systemType"]>[] = [
  "inbox",
  "sent",
  "archive",
  "spam",
  "trash",
  DRAFTS_FOLDER_ID,
];

/** Whether `folder` lists a conversation at `place`, as the server's folder predicates say. */
function lists(folder: FolderKind, place: Place) {
  if (place.gone) return false;

  const inInbox = all(is(place.mailboxState, "active"), place.hasIncoming);

  if (folder.kind === "custom") {
    return all(inInbox, is(place.folderId, folder.id));
  }

  switch (folder.systemType) {
    case "inbox": {
      return inInbox;
    }

    case "sent": {
      return all(
        place.hasOutgoing,
        place.mailboxState === undefined
          ? undefined
          : place.mailboxState !== "trash"
      );
    }

    case "trash": {
      return place.inSent && place.mailboxState === undefined
        ? false
        : is(place.mailboxState, "trash");
    }

    case "archive":
    case "spam": {
      return is(place.mailboxState, folder.systemType);
    }

    default: {
      return false;
    }
  }
}

/** A folder by id, from the cached folders or, without them, from the id. */
function folderKind(client: QueryClient, mailboxId: string, folderId: string) {
  const cached = client
    .getQueryData<FoldersData>(["folders", mailboxId])
    ?.folders.find((folder) => folder.id === folderId);

  if (cached) return cached satisfies FolderKind;
  const systemType = SYSTEM_FOLDERS.find((type) => type === folderId);

  return systemType
    ? ({ id: folderId, kind: "system", systemType } satisfies FolderKind)
    : ({ id: folderId, kind: "custom", systemType: null } satisfies FolderKind);
}

type ListQuery = {
  queryKey: QueryKey;
  folder: FolderKind;
  search: string;
  unreadOnly: boolean;
  data: Paged<ConversationListPage>;
};

/** A list's key (`conversationsQuery`): mailbox, folder, search, unread only. */
const conversationListKey = z
  .tuple([
    z.literal("conversations"),
    z.string(),
    z.string(),
    z.string(),
    z.boolean(),
  ])
  .transform((key) => ({
    folderId: key[2],
    search: key[3],
    unreadOnly: key[4],
  }));

/** The mailbox's cached conversation lists (not Drafts, whose rows are drafts). */
function cachedLists(client: QueryClient, mailboxId: string) {
  return client
    .getQueriesData<Paged<ConversationListPage>>({
      queryKey: ["conversations", mailboxId],
    })
    .flatMap(([queryKey, data]) => {
      const key = conversationListKey.safeParse(queryKey);

      if (!data || !key.success) return [];
      const { folderId, search, unreadOnly } = key.data;

      if (folderId === DRAFTS_FOLDER_ID) return [];

      return [
        {
          queryKey,
          folder: folderKind(client, mailboxId, folderId),
          search,
          unreadOnly,
          data,
        } satisfies ListQuery,
      ];
    });
}

function rowIn(pages: ConversationListPage[], conversationId: string) {
  for (const page of pages) {
    const row = page.conversations.find(
      (item) => item.conversationId === conversationId
    );

    if (row) return row;
  }

  return undefined;
}

function conversationHead(
  client: QueryClient,
  mailboxId: string,
  conversationId: string
) {
  return client.getQueryData<Paged<ConversationPage>>([
    "conversation",
    mailboxId,
    conversationId,
  ])?.pages[0];
}

/**
 * Where a conversation acted on in `sourceFolderId` is, as far as the cache
 * tells: its open conversation or current list row, else its source folder.
 */
function placeOf(
  client: QueryClient,
  mailboxId: string,
  sourceFolderId: string | undefined,
  conversationId: string,
  fallbackRow?: ConversationSummary
) {
  const cachedRow = cachedLists(client, mailboxId)
    .map((list) => rowIn(list.data.pages, conversationId))
    .find((item) => item !== undefined);

  const row = cachedRow ?? fallbackRow;

  const current =
    conversationHead(client, mailboxId, conversationId) ??
    (cachedRow?.draftId === null ? cachedRow : undefined);

  if (current) {
    const { mailboxState, folderId, hasIncoming, hasOutgoing } = current;

    return { place: { mailboxState, folderId, hasIncoming, hasOutgoing }, row };
  }

  // Undo can supply a row from before the move. Only its message directions
  // still describe it; its current location comes from the undo's source.
  const place: Place =
    row?.draftId === null
      ? { hasIncoming: row.hasIncoming, hasOutgoing: row.hasOutgoing }
      : {};

  if (sourceFolderId) {
    const folder = folderKind(client, mailboxId, sourceFolderId);

    if (folder.kind === "custom") {
      Object.assign(place, {
        mailboxState: "active",
        folderId: folder.id,
        hasIncoming: true,
      });
    } else if (folder.systemType === "inbox") {
      Object.assign(place, { mailboxState: "active", hasIncoming: true });
    } else if (folder.systemType === "sent") {
      Object.assign(place, { hasOutgoing: true, inSent: true });
    } else if (
      folder.systemType === "archive" ||
      folder.systemType === "spam" ||
      folder.systemType === "trash"
    ) {
      place.mailboxState = folder.systemType;
    }
  }

  return { place, row };
}

/** Where a conversation at `before` is after `update`, as `placeConversations` files it. */
function placeAfter(before: Place, update: ConversationUpdate, undo: boolean) {
  const state = update.mailboxState ?? (update.folderId ? "active" : undefined);

  const intoInbox =
    update.folderId !== undefined &&
    (state === undefined || state === "active");

  // Filing in the Inbox, or Spam, takes received mail only.
  if ((intoInbox || state === "spam") && before.hasIncoming === false) {
    return before;
  }

  return {
    ...before,
    mailboxState: state ?? before.mailboxState,
    folderId:
      !undo && state && state !== "active"
        ? before.folderId
        : update.folderId === undefined
          ? before.folderId
          : update.folderId,
  };
}

/** The folder a place is listed in, as places name it (`conversationFolder`); undefined when unknown. */
function placeFolder(place: Place) {
  if (place.gone) return null;

  if (place.mailboxState === undefined) return undefined;

  return conversationFolder({
    mailboxState: place.mailboxState,
    folderId: place.folderId ?? null,
    hasIncoming: place.hasIncoming,
  });
}

type Moved = {
  conversationId: string;
  row?: ConversationSummary;
  before: Place;
  after: Place;
  /** Its unread messages, for the counts. */
  unread: number;
};

function movedBy(
  client: QueryClient,
  mailboxId: string,
  change: Extract<OwnChange, { type: "move" | "delete" }>,
  sourceFolderId?: string
) {
  return change.conversationIds.map((conversationId) => {
    const { place, row } = placeOf(
      client,
      mailboxId,
      change.type === "move" ? change.sourceFolderId : sourceFolderId,
      conversationId,
      change.type === "move"
        ? change.undoSnapshot?.get(conversationId)
        : undefined
    );

    const head = conversationHead(client, mailboxId, conversationId);

    return {
      conversationId,
      row,
      before: place,
      after:
        change.type === "move"
          ? placeAfter(place, change.update, Boolean(change.undoSnapshot))
          : { ...place, gone: true },
      unread: row?.unreadCount ?? head?.unreadCount ?? 0,
    };
  });
}

/**
 * Where the conversations go, as the server's answer will say if nothing
 * surprises it (`ConversationPlace`): for the view to follow at once.
 * A thread its mail rejoins, or mail split off to Spam, is only known
 * from the answer.
 */
export function expectedPlaces(
  client: QueryClient,
  mailboxId: string,
  change: OwnChange
) {
  if (change.type === "empty") {
    return cachedLists(client, mailboxId)
      .filter((list) => list.folder.id === change.folder)
      .flatMap((list) => list.data.pages)
      .flatMap((page) => page.conversations)
      .map((row) => ({
        from: row.conversationId,
        conversationId: row.conversationId,
        folder: null,
        left: true,
      }));
  }

  if (change.type !== "move" && change.type !== "delete") return [];

  return movedBy(client, mailboxId, change).flatMap((moved) => {
    const from = placeFolder(moved.before);
    const to = placeFolder(moved.after);

    if (to === undefined) return [];

    return [
      {
        from: moved.conversationId,
        conversationId: moved.conversationId,
        folder: to,
        left: from !== to,
      },
    ];
  });
}

/** Keep list rows so Undo can put them back before its request completes. */
export function captureUndo(
  client: QueryClient,
  mailboxId: string,
  conversationIds: readonly string[]
) {
  const rows = new Map<string, ConversationSummary>();
  const selected = new Set(conversationIds);

  for (const list of cachedLists(client, mailboxId)) {
    for (const page of list.data.pages) {
      for (const row of page.conversations) {
        if (selected.has(row.conversationId) && !rows.has(row.conversationId)) {
          rows.set(row.conversationId, row);
        }
      }
    }
  }

  return rows;
}

function withoutRow(pages: ConversationListPage[], conversationId: string) {
  return pages.map((page) =>
    page.conversations.some((item) => item.conversationId === conversationId)
      ? {
          ...page,
          conversations: page.conversations.filter(
            (item) => item.conversationId !== conversationId
          ),
        }
      : page
  );
}

/**
 * `pages` with `row` in its place. A row older than everything loaded
 * belongs to a page not loaded yet, unless the list has no more.
 */
function withRow(pages: ConversationListPage[], row: ConversationSummary) {
  for (const [pageIndex, page] of pages.entries()) {
    const index = page.conversations.findIndex((item) => newerThan(row, item));

    if (index !== -1) {
      const next = [...pages];
      next[pageIndex] = {
        ...page,
        conversations: [
          ...page.conversations.slice(0, index),
          row,
          ...page.conversations.slice(index),
        ],
      };

      return next;
    }
  }

  const last = pages.at(-1);

  if (!last || last.nextCursor) return pages;

  return [
    ...pages.slice(0, -1),
    { ...last, conversations: [...last.conversations, row] },
  ];
}

function setLists(
  client: QueryClient,
  mailboxId: string,
  update: (list: ListQuery) => ConversationListPage[] | null
) {
  for (const list of cachedLists(client, mailboxId)) {
    const pages = update(list);

    if (pages) {
      client.setQueryData<Paged<ConversationListPage>>(list.queryKey, {
        ...list.data,
        pages: pages.map((page, index) => ({
          ...page,
          version: list.data.pages[index]?.version ?? page.version,
        })),
      });
    }
  }
}

/** Adds `delta(folder)` to each folder's counts, and the Inbox's to the mailbox's. */
function adjustCounts(
  client: QueryClient,
  mailboxId: string,
  delta: (folder: FolderKind) => { total: number; unread: number }
) {
  client.setQueryData<FoldersData>(
    ["folders", mailboxId],
    (data) =>
      data && {
        ...data,
        folders: data.folders.map((folder) => {
          const { total, unread } = delta(folder);

          return total || unread
            ? {
                ...folder,
                totalCount: Math.max(0, folder.totalCount + total),
                unreadCount: Math.max(0, folder.unreadCount + unread),
              }
            : folder;
        }),
      }
  );

  const inbox = delta({ id: "inbox", kind: "system", systemType: "inbox" });

  if (!inbox.unread) return;

  client.setQueryData<MailboxesData>(
    ["mailboxes"],
    (data) =>
      data && {
        ...data,
        mailboxes: data.mailboxes.map((mailbox) =>
          mailbox.id === mailboxId
            ? {
                ...mailbox,
                unreadCount: Math.max(0, mailbox.unreadCount + inbox.unread),
              }
            : mailbox
        ),
      }
  );
}

function movedRow(row: ConversationSummary, after: Place) {
  if (row.draftId !== null) return row;
  const mailboxState = after.mailboxState ?? row.mailboxState;
  const folderId = after.folderId === undefined ? row.folderId : after.folderId;

  return mailboxState === row.mailboxState && folderId === row.folderId
    ? row
    : { ...row, mailboxState, folderId };
}

function applyMoves(client: QueryClient, mailboxId: string, moves: Moved[]) {
  const byId = new Map(moves.map((move) => [move.conversationId, move]));

  setLists(client, mailboxId, (list) => {
    const unseen = new Map(byId);
    let changed = false;

    let pages = list.data.pages.map((page) => {
      const conversations = page.conversations.flatMap((row) => {
        const move = byId.get(row.conversationId);

        if (!move) return [row];
        unseen.delete(row.conversationId);

        if (lists(list.folder, move.after) === false) return [];

        // Inbox and Sent can keep a row across a move.
        return [movedRow(row, move.after)];
      });

      if (
        conversations.length === page.conversations.length &&
        conversations.every((row, i) => row === page.conversations[i])
      ) {
        return page;
      }

      changed = true;

      return { ...page, conversations };
    });

    for (const moved of unseen.values()) {
      if (
        moved.row &&
        !list.search &&
        lists(list.folder, moved.after) === true &&
        lists(list.folder, moved.before) !== true &&
        (!list.unreadOnly || moved.row.isUnread)
      ) {
        const next = withRow(pages, {
          ...movedRow(moved.row, moved.after),
          searchMatch: null,
        });

        changed ||= next !== pages;
        pages = next;
      }
    }

    return changed ? pages : null;
  });

  adjustCounts(client, mailboxId, (folder) => {
    let total = 0;
    let unread = 0;

    for (const moved of moves) {
      const was = lists(folder, moved.before);
      const will = lists(folder, moved.after);

      if (was === undefined || will === undefined || was === will) continue;
      const sign = will ? 1 : -1;
      total += sign;
      unread += sign * moved.unread;
    }

    return { total, unread };
  });

  for (const moved of moves) {
    if (moved.after.gone) continue;
    const { mailboxState, folderId } = moved.after;

    client.setQueryData<Paged<ConversationPage>>(
      ["conversation", mailboxId, moved.conversationId],
      (data) =>
        data && {
          ...data,
          pages: data.pages.map((page) => ({
            ...page,
            mailboxState: mailboxState ?? page.mailboxState,
            folderId: folderId === undefined ? page.folderId : folderId,
          })),
        }
    );
  }
}

function emptyFolder(
  client: QueryClient,
  mailboxId: string,
  folder: "trash" | "spam"
) {
  const deleted = [
    ...new Set(
      expectedPlaces(client, mailboxId, { type: "empty", folder }).map(
        (place) => place.from
      )
    ),
  ];

  applyMoves(
    client,
    mailboxId,
    movedBy(
      client,
      mailboxId,
      { type: "delete", conversationIds: deleted },
      folder
    )
  );

  // What wasn't loaded goes too.
  setLists(client, mailboxId, (list) =>
    list.folder.id === folder
      ? list.data.pages.map((page) => ({
          ...page,
          conversations: [],
          nextCursor: null,
        }))
      : null
  );

  client.setQueryData<FoldersData>(
    ["folders", mailboxId],
    (data) =>
      data && {
        ...data,
        folders: data.folders.map((item) =>
          item.id === folder ? { ...item, totalCount: 0, unreadCount: 0 } : item
        ),
      }
  );
}

function withViewer(
  viewers: ConversationPage["messages"][number]["viewedBy"],
  isRead: boolean,
  reader: Reader | undefined
) {
  if (!reader) return viewers;

  if (!isRead) {
    return viewers.filter((viewer) => viewer.userId !== reader.userId);
  }

  return viewers.some((viewer) => viewer.userId === reader.userId)
    ? viewers
    : [...viewers, { ...reader, readAt: new Date().toISOString() }];
}

/**
 * Read state of whole conversations (`messageId` absent) or one message:
 * the conversation's messages, its rows, and the counts of the folders
 * that list it.
 */
function applyRead(
  client: QueryClient,
  mailboxId: string,
  input: {
    sourceFolderId?: string;
    conversationId: string;
    messageId?: string;
    isRead: boolean;
    reader?: Reader;
  }
) {
  const key = ["conversation", mailboxId, input.conversationId];
  const conversation = client.getQueryData<Paged<ConversationPage>>(key);

  const { place, row } = placeOf(
    client,
    mailboxId,
    input.sourceFolderId,
    input.conversationId
  );

  const allIncoming = !input.messageId && input.isRead;
  // The first page is the newest. Within each page the newest message is last.
  let target: ConversationPage["messages"][number] | undefined;

  if (!allIncoming) {
    for (const page of conversation?.pages ?? []) {
      target = input.messageId
        ? page.messages.find((message) => message.id === input.messageId)
        : page.messages.findLast((message) => message.direction === "incoming");

      if (target) break;
    }
  }

  const unreadBefore = conversation?.pages[0]?.unreadCount ?? row?.unreadCount;
  let delta = 0;

  if (allIncoming) {
    delta = -(unreadBefore ?? 0);
  } else if (target) {
    if (target.direction === "incoming" && target.isRead !== input.isRead) {
      delta = input.isRead ? -1 : 1;
    }
  } else if (!input.messageId && place.hasIncoming && unreadBefore === 0) {
    // The newest incoming message may be outside the loaded pages.
    delta = 1;
  }

  client.setQueryData<Paged<ConversationPage>>(
    key,
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          unreadCount: Math.max(0, page.unreadCount + delta),
          messages: page.messages.map((item) =>
            (allIncoming && item.direction === "incoming") ||
            item.id === target?.id
              ? {
                  ...item,
                  isRead: input.isRead,
                  viewedBy: withViewer(
                    item.viewedBy,
                    input.isRead,
                    input.reader
                  ),
                }
              : item
          ),
        })),
      }
  );

  if (!delta) return;
  const unconfirmed = new Set<QueryKey>();

  setLists(client, mailboxId, (list) => {
    const { pages: listPages } = list.data;
    const listed = rowIn(listPages, input.conversationId);

    if (!listed) {
      if (!list.unreadOnly || delta < 0) return null;
      const member = lists(list.folder, place);

      if (member === false) return null;

      const matches = list.search
        ? client.getQueryData<Paged<ConversationListPage>>([
            "conversations",
            mailboxId,
            list.folder.id,
            list.search,
            false,
          ])
        : undefined;

      const candidate = list.search
        ? rowIn(matches?.pages ?? [], input.conversationId)
        : row;

      if (!candidate || member !== true) {
        // The server can resolve a search match or folder membership missing from the cache.
        unconfirmed.add(list.queryKey);

        return null;
      }

      return withRow(listPages, {
        ...candidate,
        ...(!list.search && { searchMatch: null }),
        unreadCount: (unreadBefore ?? 0) + delta,
        isUnread: true,
      });
    }

    const unreadCount = Math.max(0, listed.unreadCount + delta);

    if (list.unreadOnly && !unreadCount) {
      return withoutRow(listPages, input.conversationId);
    }

    return listPages.map((page) => ({
      ...page,
      conversations: page.conversations.map((item) =>
        item.conversationId === input.conversationId
          ? { ...item, unreadCount, isUnread: unreadCount > 0 }
          : item
      ),
    }));
  });

  adjustCounts(client, mailboxId, (folder) => ({
    total: 0,
    unread: lists(folder, place) === true ? delta : 0,
  }));

  return unconfirmed;
}

function applyOwnChange(
  client: QueryClient,
  mailboxId: string,
  change: OwnChange
) {
  switch (change.type) {
    case "move":
    case "delete": {
      applyMoves(client, mailboxId, movedBy(client, mailboxId, change));
      break;
    }

    case "empty": {
      emptyFolder(client, mailboxId, change.folder);
      break;
    }

    case "read": {
      for (const conversationId of change.conversationIds) {
        applyRead(client, mailboxId, {
          sourceFolderId: change.sourceFolderId,
          conversationId,
          isRead: change.isRead,
          reader: change.reader,
        });
      }

      break;
    }

    default: {
      return applyRead(client, mailboxId, change);
    }
  }
}

/**
 * Data that reflected `previousVersion` reflects `version` now: the own
 * change between them is in it already, so its echo refetches nothing.
 */
function confirmVersion(
  client: QueryClient,
  mailboxId: string,
  { previousVersion, version }: { previousVersion: number; version: number },
  unconfirmed: ReadonlySet<QueryKey> | undefined
) {
  const bump = <T extends Versioned>(item: T) =>
    item.version === previousVersion ? { ...item, version } : item;

  for (const group of ["conversations", "conversation"] as const) {
    for (const [queryKey, data] of client.getQueriesData<Paged<Versioned>>({
      queryKey: [group, mailboxId],
    })) {
      if (data && !unconfirmed?.has(queryKey)) {
        client.setQueryData(queryKey, { ...data, pages: data.pages.map(bump) });
      }
    }
  }

  client.setQueryData<Versioned>(
    ["folders", mailboxId],
    (data) => data && bump(data)
  );

  client.setQueryData<MailboxesData>(
    ["mailboxes"],
    (data) =>
      data && {
        ...data,
        mailboxes: data.mailboxes.map((mailbox) =>
          mailbox.id === mailboxId ? bump(mailbox) : mailbox
        ),
      }
  );
}

/** What `beginOwnChange` showed, for the mutation's other callbacks. */
export type OwnChangeContext = {
  /** The mailbox's data before the change, to put back if it fails. */
  snapshot: [QueryKey, unknown][];
  previousMailbox: (Mailbox & Versioned) | undefined;
  /** The version announced when the change began. */
  announcedAtStart: number | undefined;
  /** Lists the server may not have as the cache shows them. */
  unconfirmed: Set<QueryKey>;
};

/**
 * The one way the cache shows this person's own changes of a mailbox at
 * once: the `onMutate` of a mutation keyed `ownChangeKey(mailboxId)`.
 * Fetches in flight are cancelled, and the cached lists (rows out of the
 * folder they left, into the one they went to), conversations and counts
 * of the mailbox change. Its data isn't read again until the last such
 * mutation settles (`ownChangeSettled`); `ownChangeDone` reads it once
 * (with the realtime echo, not twice), `ownChangeFailed` puts it back.
 */
export async function beginOwnChange(
  client: QueryClient,
  mailboxId: string,
  ...changes: OwnChange[]
) {
  const state = refreshState(client);

  // A read in flight may predate the change; it is read again after it. A
  // first load is left alone: cancelled, it would have nothing to show.
  const fetching = mailboxQueries(client, mailboxId).filter(
    (query) =>
      query.state.fetchStatus === "fetching" && query.state.data !== undefined
  );

  await Promise.all(
    fetching.map((query) =>
      client.cancelQueries({ queryKey: query.queryKey, exact: true })
    )
  );

  for (const query of fetching) {
    state.refetchedFor.delete(`${mailboxId}\0${query.queryHash}`);
  }

  if (fetching.length) state.checked.add(mailboxId);

  const previousMailbox = client
    .getQueryData<MailboxesData>(["mailboxes"])
    ?.mailboxes.find((mailbox) => mailbox.id === mailboxId);

  const snapshot = MAILBOX_GROUPS.flatMap((group) =>
    client.getQueriesData({ queryKey: [group, mailboxId] })
  );

  const announcedAtStart = state.announced.get(mailboxId);
  const unconfirmed = new Set<QueryKey>();

  for (const change of changes) {
    for (const key of applyOwnChange(client, mailboxId, change) ?? []) {
      unconfirmed.add(key);
    }
  }

  return {
    snapshot,
    previousMailbox,
    announcedAtStart,
    unconfirmed,
  } satisfies OwnChangeContext;
}

/**
 * The server made the change (`onSuccess`). With the versions it went
 * between, data at the first moves on; without, the mailbox is read once
 * its echo comes.
 */
export function ownChangeDone(
  client: QueryClient,
  mailboxId: string,
  context: OwnChangeContext,
  versions?: { previousVersion: number; version: number }
) {
  const state = refreshState(client);
  // React Query keeps settled mutations, and their context, in memory.
  context.snapshot.length = 0;

  if (versions) {
    confirmVersion(client, mailboxId, versions, context.unconfirmed);
    state.announced.set(
      mailboxId,
      Math.max(state.announced.get(mailboxId) ?? -1, versions.version)
    );
    state.checked.add(mailboxId);
  } else if (context.announcedAtStart === undefined) {
    // No realtime here: nothing will say the change is in.
    state.forced.add(mailboxId);
  } else if (
    (state.announced.get(mailboxId) ?? -1) > context.announcedAtStart
  ) {
    state.checked.add(mailboxId);
  } else {
    clearTimeout(state.echoWaits.get(mailboxId));
    state.echoWaits.set(
      mailboxId,
      setTimeout(() => {
        state.echoWaits.delete(mailboxId);
        state.forced.add(mailboxId);
        schedule(client, state);
      }, ECHO_WAIT_MS)
    );
  }
}

/**
 * The server refused the change (`onError`): the cache goes back as it
 * was. When a later own change of the mailbox began meanwhile, restoring
 * would take that one out too, so the mailbox is read again instead.
 */
export function ownChangeFailed(
  client: QueryClient,
  mailboxId: string,
  context: OwnChangeContext | undefined
) {
  // Without a context the change never showed.
  if (!context) return;
  const state = refreshState(client);

  const last = client
    .getMutationCache()
    .findAll({ mutationKey: ownChangeKey(mailboxId) })
    .at(-1);

  if (last?.state.context === context) {
    const { previousMailbox } = context;

    if (previousMailbox) {
      client.setQueryData<MailboxesData>(
        ["mailboxes"],
        (data) =>
          data && {
            ...data,
            mailboxes: data.mailboxes.map((mailbox) =>
              mailbox.id === mailboxId &&
              mailbox.version === previousMailbox.version
                ? { ...mailbox, unreadCount: previousMailbox.unreadCount }
                : mailbox
            ),
          }
      );
    }

    for (const [queryKey, data] of context.snapshot) {
      client.setQueryData(queryKey, data);
    }

    state.checked.add(mailboxId);
  } else state.forced.add(mailboxId);

  context.snapshot.length = 0;
}

/**
 * Either way (`onSettled`): the last own change of the mailbox in flight
 * reads what the changes left to read.
 */
export function ownChangeSettled(client: QueryClient, mailboxId: string) {
  if (client.isMutating({ mutationKey: ownChangeKey(mailboxId) }) === 1) {
    schedule(client, refreshState(client));
  }
}
