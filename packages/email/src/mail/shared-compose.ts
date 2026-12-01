import type { SharedContent } from "@open-workspace/core/ui";

import { newDraftId } from "./use-drafts";

/** What the composer opens with from a share: a subject, text and files. */
export type SharedMessage = { subject: string; text: string; files: File[] };

/** Shares waiting for their composer, by its draft id. */
const waiting = new Map<string, SharedMessage>();

/**
 * Mail's "New message" share target: a new message in the home mailbox
 * with the shared title as its subject, the text and link in its body, and
 * the files attached.
 */
export function composeShared(
  shared: SharedContent,
  app: { navigate: (to: string) => void }
) {
  const draftId = newDraftId();

  const text = [
    shared.text,
    shared.url && !shared.text?.includes(shared.url) ? shared.url : undefined,
  ]
    .filter(Boolean)
    .join("\n");

  waiting.set(draftId, {
    subject: shared.title ?? "",
    text,
    files: shared.files,
  });
  app.navigate(`/?compose=new-${draftId}`);
}

/** The share a new composer opens with, if it is for one. */
export function sharedMessage(draftId: string) {
  return waiting.get(draftId);
}

/** The composer took its share. */
export function forgetSharedMessage(draftId: string) {
  waiting.delete(draftId);
}
