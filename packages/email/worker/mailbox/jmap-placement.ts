import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import type { ImportPlacement } from "../../shared/mail-import";
import { systemFolderDefinitions } from "./folder-model";
import type { Placement } from "./placement";

/** How an Email/set patch changes an email's Mailboxes: all of them, or some added and removed. */
export type MailboxChange = {
  replace: string[] | null;
  add: string[];
  remove: string[];
};

/**
 * Where an email's conversation goes for a change to its Mailboxes
 * (conversations move as a whole, as in the app), decided by what the
 * client added and removed, since a move takes one Mailbox off and puts
 * another on while the email may be in two:
 *
 * - Trash, then Spam, added: there.
 * - A custom folder added: the Inbox, with that folder.
 * - Inbox added: the Inbox, out of any folder taken off.
 * - Archive added, or Inbox taken off (a label's Inbox): Archive.
 * - A folder taken off alone: the Inbox, out of it.
 * - Sent follows the email's direction and decides nothing.
 *
 * "unchanged" when only Sent was touched; null when the change can't apply:
 * Drafts, an unknown folder, two folders, or nothing left.
 */
export function placementForChange(
  folderExists: (id: string) => boolean,
  email: { mailboxIds: readonly string[]; sent: boolean },
  change: MailboxChange
) {
  const current = email.mailboxIds;
  const before = new Set(current);
  const after = new Set(change.replace ?? current);

  for (const id of change.add) after.add(id);

  for (const id of change.remove) after.delete(id);

  const added = [...after].filter((id) => !before.has(id) && id !== "sent");
  const removed = [...before].filter((id) => !after.has(id) && id !== "sent");

  if (!after.size || after.has(DRAFTS_FOLDER_ID)) return null;

  // Sent alone holds sent mail only: received mail can't go there.
  if (after.size === 1 && after.has("sent") && !email.sent) return null;

  const isCustom = (id: string) =>
    !systemFolderDefinitions.some((mailbox) => mailbox.id === id);

  const addedFolders = added.filter(isCustom);

  if (addedFolders.length > 1) return null;
  const [folderId] = addedFolders;

  if (folderId && (email.sent || !folderExists(folderId))) return null;

  // Leaving the Inbox keeps the conversation's folder for when it returns, as the app does.
  if (added.includes("trash")) {
    return { mailboxState: "trash" } satisfies Placement;
  }

  if (added.includes("spam")) {
    if (email.sent) return null;

    return { mailboxState: "spam" } satisfies Placement;
  }

  if (folderId) return { mailboxState: "active", folderId } satisfies Placement;

  if (added.includes("inbox")) {
    return removed.some(isCustom)
      ? ({ mailboxState: "active", folderId: null } satisfies Placement)
      : ({ mailboxState: "active" } satisfies Placement);
  }

  if (added.includes("archive") || removed.includes("inbox")) {
    return { mailboxState: "archive" } satisfies Placement;
  }

  if (removed.some(isCustom)) {
    return { mailboxState: "active", folderId: null } satisfies Placement;
  }

  // Taken out of Trash, Spam or Archive with nothing new: back to the Inbox.
  if (removed.length) return { mailboxState: "active" } satisfies Placement;

  // Nothing changes but Sent.
  return added.length ? null : "unchanged";
}

/** An import names all its mailboxes at once. Reject combinations that reading it back would drop. */
export function placementForImport(
  folderExists: (id: string) => boolean,
  mailboxIds: string[]
) {
  const sent = mailboxIds.includes("sent");

  const place = placementForChange(
    folderExists,
    { sent, mailboxIds: [] },
    {
      replace: mailboxIds,
      add: [],
      remove: [],
    }
  );

  if (!place) return null;

  const placement: ImportPlacement =
    place === "unchanged"
      ? "sent"
      : place.mailboxState === "active"
        ? "inbox"
        : place.mailboxState;

  const folderId = place === "unchanged" ? null : (place.folderId ?? null);

  // A label also appears in Inbox, and archived outgoing mail also appears in Sent.
  if (mailboxIds.length > 1) {
    const inboxLabel = folderId && mailboxIds.includes("inbox");
    const archivedSent = sent && placement === "archive";

    if (mailboxIds.length !== 2 || !(inboxLabel || archivedSent)) return null;
  }

  return {
    placement,
    folderId,
    direction: sent
      ? ("outgoing" as const)
      : placement === "inbox"
        ? ("incoming" as const)
        : null,
  };
}
