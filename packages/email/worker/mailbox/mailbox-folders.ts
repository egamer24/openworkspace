/** A mailbox's folders: the system ones at their places, and custom ones. */
import { required } from "@open-workspace/core/shared";
import { eq } from "drizzle-orm";

import {
  DRAFTS_FOLDER_ID,
  FOLDER_ORDER_STEP,
  MOVABLE_SYSTEM_FOLDER_IDS,
  folderOrderPositions,
  isCompleteFolderOrder,
  sortFolders,
} from "../../shared/folder-order";
import { MAX_CUSTOM_FOLDER_COUNT } from "../../shared/mail";
import { systemFolderDefinitions } from "./folder-model";
import { folders, systemFolderOrder } from "./schema";
import { IMPORTED_FOLDERS_KEY } from "./support";
import type { MailFolder, MailboxContext } from "./support";

/** The system folders at their places in the mailbox's folder order. */
export function systemFolders(m: MailboxContext) {
  const stored = new Map(
    m.db
      .select()
      .from(systemFolderOrder)
      .all()
      .map((row) => [row.folderId, row.sortOrder])
  );

  return systemFolderDefinitions.map((folder) => ({
    ...folder,
    sortOrder:
      folder.id === "inbox" ? 0 : (stored.get(folder.id) ?? folder.sortOrder),
  }));
}

export function getFolder(m: MailboxContext, id: string) {
  const system = systemFolders(m).find((folder) => folder.id === id);

  if (system) {
    return {
      ...system,
      kind: "system",
    } satisfies MailFolder;
  }

  const custom = m.db.select().from(folders).where(eq(folders.id, id)).all()[0];

  return custom
    ? ({ ...custom, kind: "custom", systemType: null } satisfies MailFolder)
    : null;
}

export function folderNameTaken(
  m: MailboxContext,
  name: string,
  excludingId?: string
) {
  const normalized = name.toLocaleLowerCase("en-US");

  return (
    normalized === DRAFTS_FOLDER_ID ||
    systemFolderDefinitions.some(
      (folder) => folder.name.toLocaleLowerCase("en-US") === normalized
    ) ||
    m.db
      .select({ id: folders.id, name: folders.name })
      .from(folders)
      .all()
      .some(
        (folder) =>
          folder.id !== excludingId &&
          folder.name.toLocaleLowerCase("en-US") === normalized
      )
  );
}

export function createFolder(m: MailboxContext, id: string, name: string) {
  const result = insertFolder(m, id, name);

  if (result.status === "ok") void m.announce({ inboxChanged: false });

  return result;
}

/**
 * Adds a custom folder. It goes after Inbox and the custom folders right
 * after it, before the first system folder; `place: "end"` puts it after
 * every folder instead, for a restore that then sets its saved place.
 */
export function insertFolder(
  m: MailboxContext,
  id: string,
  name: string,
  { place = "after-inbox" }: { place?: "after-inbox" | "end" } = {}
) {
  const normalizedName = name.trim();

  if (!normalizedName || normalizedName.length > 80) {
    return { status: "invalid" as const };
  }

  const existing = m.db
    .select({
      id: folders.id,
      name: folders.name,
      sortOrder: folders.sortOrder,
    })
    .from(folders)
    .all();

  if (existing.length >= MAX_CUSTOM_FOLDER_COUNT) {
    return { status: "limit" as const };
  }

  if (folderNameTaken(m, normalizedName)) {
    return { status: "conflict" as const };
  }

  const system = systemFolders(m);

  const last = Math.max(
    ...existing.map((item) => item.sortOrder),
    ...system.map((item) => item.sortOrder)
  );

  const folder = m.db
    .insert(folders)
    .values({ id, name: normalizedName, sortOrder: last + FOLDER_ORDER_STEP })
    .returning()
    .get();

  if (place === "after-inbox") {
    const order = sortFolders([...system, ...existing])
      .map((item) => item.id)
      .filter((itemId) => itemId !== "inbox");

    const firstSystem = order.findIndex((itemId) =>
      MOVABLE_SYSTEM_FOLDER_IDS.some((systemId) => systemId === itemId)
    );

    order.splice(firstSystem === -1 ? order.length : firstSystem, 0, id);
    writeFolderOrder(m, order);
    folder.sortOrder = required(
      folderOrderPositions(order).find((item) => item.id === id),
      "the new folder is in the order"
    ).sortOrder;
  }

  return { status: "ok" as const, folder };
}

export function renameFolder(m: MailboxContext, id: string, name: string) {
  const normalizedName = name.trim();

  if (!normalizedName || normalizedName.length > 80) {
    return { status: "invalid" as const };
  }

  if (
    !getFolder(m, id) ||
    systemFolderDefinitions.some((item) => item.id === id)
  ) {
    return { status: "not_found" as const };
  }

  if (folderNameTaken(m, normalizedName, id)) {
    return { status: "conflict" as const };
  }

  const [folder] = m.db
    .update(folders)
    .set({ name: normalizedName })
    .where(eq(folders.id, id))
    .returning()
    .all();

  if (!folder) return { status: "not_found" as const };
  void m.announce({ inboxChanged: false });

  return { status: "ok" as const, folder };
}

export function deleteFolder(m: MailboxContext, id: string) {
  const deleted = m.db
    .delete(folders)
    .where(eq(folders.id, id))
    .returning({ id: folders.id })
    .all()[0];

  if (!deleted) return { status: "not_found" as const };
  void m.announce({ inboxChanged: false });

  return { status: "ok" as const };
}

/**
 * Sets the one order of every folder but Inbox: each system folder and
 * custom folder exactly once, so system folders can sit among custom ones.
 */
export function reorderFolders(m: MailboxContext, folderIds: string[]) {
  const customIds = m.db
    .select({ id: folders.id })
    .from(folders)
    .all()
    .map((folder) => folder.id);

  if (!isCompleteFolderOrder(folderIds, customIds)) {
    return { status: "conflict" as const };
  }

  writeFolderOrder(m, folderIds);
  // Every folder is now where the person put it, so a later restore leaves
  // the imports' folders where they are too.
  m.state.storage.kv.delete(IMPORTED_FOLDERS_KEY);
  void m.announce({ inboxChanged: false });

  return { status: "ok" as const };
}

/**
 * Stores a complete order of every folder but Inbox (see `reorderFolders`).
 * Synchronous writes, so they land together, also inside an import's or a
 * restore's transaction.
 */
function writeFolderOrder(m: MailboxContext, folderIds: string[]) {
  const system = new Set<string>(MOVABLE_SYSTEM_FOLDER_IDS);

  for (const { id, sortOrder } of folderOrderPositions(folderIds)) {
    if (system.has(id)) {
      m.db
        .insert(systemFolderOrder)
        .values({ folderId: id, sortOrder })
        .onConflictDoUpdate({
          target: systemFolderOrder.folderId,
          set: { sortOrder },
        })
        .run();
    } else {
      m.db.update(folders).set({ sortOrder }).where(eq(folders.id, id)).run();
    }
  }
}
