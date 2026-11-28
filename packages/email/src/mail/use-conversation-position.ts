import { useState } from "react";

import { newerThan } from "./conversation-order";
import type { ConversationSummary } from "./types";

/** Next and Previous follow folder order, even after reading removes the open row from Unread. */
export function useConversationPosition(
  rows: ConversationSummary[],
  id: string | undefined,
  unreadScope: string | null
) {
  const index = rows.findIndex((row) => row.conversationId === id);
  const row = rows[index];

  const [last, setLast] = useState<{
    scope: string;
    row: ConversationSummary;
  } | null>(null);

  const same =
    last && last.scope === unreadScope && last.row.conversationId === id;

  if (
    unreadScope &&
    row &&
    (!same || last.row.id !== row.id || last.row.timelineAt !== row.timelineAt)
  ) {
    setLast({ scope: unreadScope, row });
  } else if (last && !same) {
    setLast(null);
  }

  const anchor = row ?? (same ? last.row : undefined);

  function nextIndex(list: ConversationSummary[]) {
    if (!anchor) return -1;
    const after = list.findIndex((item) => newerThan(anchor, item));

    return after === -1 ? list.length : after;
  }

  const after = index === -1 ? nextIndex(rows) : index + 1;

  return {
    index,
    previous: rows[index === -1 ? after - 1 : index - 1],
    next: rows[after],
    atLoadedEnd: after !== -1 && after === rows.length,
    nextIndex,
  };
}
