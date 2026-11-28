import type { ImportPlacement } from "../../shared/mail-import";
import type { MailboxState } from "./folder-model";
import { placementRank } from "./placement";

/** A conversation's place: its state, and its custom folder while it is in the Inbox. */
export type ConversationPlacement = {
  mailboxState: MailboxState;
  folderId: string | null;
};

/** A place's strength (`placementRank`); a sent message on its own has no say. */
function rank(placement: ConversationPlacement | null) {
  return placement ? placementRank(placement) : 0;
}

/** The place an imported message asks for, or null for none (`sent`). */
export function requestedPlacement(
  placement: ImportPlacement,
  folderId: string | null
) {
  switch (placement) {
    case "inbox": {
      return {
        mailboxState: "active",
        folderId,
      } satisfies ConversationPlacement;
    }

    case "archive": {
      return {
        mailboxState: "archive",
        folderId: null,
      } satisfies ConversationPlacement;
    }

    case "spam": {
      return {
        mailboxState: "spam",
        folderId: null,
      } satisfies ConversationPlacement;
    }

    case "trash": {
      return {
        mailboxState: "trash",
        folderId: null,
      } satisfies ConversationPlacement;
    }

    case "sent": {
      return null;
    }

    default: {
      const unexpected: never = placement;
      throw new Error(`Unknown import placement ${String(unexpected)}`);
    }
  }
}

/**
 * Where a conversation goes once an imported message joins it: the stronger
 * of where it was before (null when it is new) and where the message asks
 * for; on a tie, where it was. Null leaves the conversation as indexing put it.
 */
export function mergedPlacement(
  before: ConversationPlacement | null,
  requested: ConversationPlacement | null
) {
  if (!before) return requested;

  return rank(requested) > rank(before) ? requested : before;
}
