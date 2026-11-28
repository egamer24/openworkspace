import type { ConversationSummary } from "./types";

/** Newest first, as lists are ordered (`timeline_at desc, latest_email_id desc`). */
export function newerThan(
  left: ConversationSummary,
  right: ConversationSummary
) {
  return (
    left.timelineAt > right.timelineAt ||
    (left.timelineAt === right.timelineAt && left.id > right.id)
  );
}
