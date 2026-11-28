import { restoreFocus } from "@open-workspace/core/ui";

/** The list pane, which takes focus when no row can. */
export const CONVERSATION_LIST_ID = "mail-conversation-list";

/** The list row button of a conversation, if it is listed. */
function rowButton(conversationId: string) {
  return document.querySelector<HTMLElement>(
    `li[data-conversation-id="${CSS.escape(conversationId)}"] > button`
  );
}

/**
 * Focus after an action that takes the focused control away: the first of
 * `conversationIds`'s rows that is listed then, else the list itself.
 */
export function focusListAfter(conversationIds: readonly string[]) {
  restoreFocus(() => [
    ...conversationIds.map(rowButton),
    document.querySelector<HTMLElement>(`#${CONVERSATION_LIST_ID}`),
  ]);
}

/**
 * The rows to focus once `ids` leave the list (`listed`, in its order): the
 * one after the first of them still listed, else the one before.
 */
export function rowsAround(
  listed: readonly { conversationId: string }[],
  ids: ReadonlySet<string>,
  /** Whether they stay listed (marked read or unread), to focus the first. */
  staying = false
) {
  const index = listed.findIndex((item) => ids.has(item.conversationId));

  if (index === -1) return [];
  const first = listed[index]?.conversationId;

  if (staying && first) return [first];

  const remaining = (item: { conversationId: string }) =>
    !ids.has(item.conversationId);

  return [
    listed.slice(index + 1).find(remaining),
    listed.slice(0, index).findLast(remaining),
  ].flatMap((item) => (item ? [item.conversationId] : []));
}
