import { z } from "zod";

import type { ConversationCursorPosition } from "../mailbox/support";

const CURSOR_VERSION = 1;

function toBase64Url(value: string) {
  return new TextEncoder()
    .encode(value)
    .toBase64({ alphabet: "base64url", omitPadding: true });
}

function fromBase64Url(value: string) {
  return new TextDecoder().decode(
    Uint8Array.fromBase64(value, { alphabet: "base64url" })
  );
}

export function encodeConversationCursor(position: ConversationCursorPosition) {
  return toBase64Url(
    JSON.stringify([CURSOR_VERSION, position.timelineAt, position.emailId])
  );
}

/** `[version, timelineAt, emailId]`, as encodeConversationCursor writes it. */
const ConversationCursor = z.tuple([
  z.literal(CURSOR_VERSION),
  z.int(),
  z.string().min(1),
]);

export function decodeConversationCursor(value: string) {
  try {
    const decoded = ConversationCursor.safeParse(
      JSON.parse(fromBase64Url(value))
    );

    if (!decoded.success) return null;
    const [, timelineAt, emailId] = decoded.data;

    return { timelineAt, emailId };
  } catch {
    return null;
  }
}
