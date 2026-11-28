import { conversationFolder } from "../../shared/folder-order";
import type { ConversationSummary } from "./types";

/**
 * Which actions conversations in a folder offer, the same for the open
 * conversation's bar and a selection's toolbar. `folder` is where they are
 * listed (`conversationFolder` for one conversation): a system folder's
 * id, or "custom" for a folder of the person's.
 */
export function conversationActionsIn(
  folder: "inbox" | "custom" | "sent" | "archive" | "spam" | "trash"
) {
  const inInbox = folder === "inbox" || folder === "custom";

  return {
    /** Out of the Inbox, and out of Sent (a thread you started). */
    archive: inInbox || folder === "sent",
    /** Back to the Inbox from Archive or Trash. */
    restore: folder === "archive" || folder === "trash",
    /** Back from Spam, which also trusts the senders. */
    notSpam: folder === "spam",
    trash: folder !== "trash",
    /** For people who can send from the mailbox. */
    deleteForever: folder === "trash",
    /** Received mail in the Inbox or Archive. */
    report: inInbox || folder === "archive",
  };
}

/** The folder kind `conversationActionsIn` takes, from a folder's id: a system folder's, else one of the person's. */
export function actionFolder(folderId: string) {
  switch (folderId) {
    case "inbox":
    case "sent":
    case "archive":
    case "spam":
    case "trash": {
      return folderId;
    }

    default: {
      return "custom";
    }
  }
}

/** Sent can show both active and archived conversations in the same selection. */
export function canArchiveOrRestore(
  row: ConversationSummary,
  state: "archive" | "active"
) {
  if (row.draftId !== null) return false;
  const actions = conversationActionsIn(actionFolder(conversationFolder(row)));

  return state === "archive" ? actions.archive : actions.restore;
}
