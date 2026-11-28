/** JMAP's view of kept drafts and their transition to Sent. */
import { z } from "zod";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import { canReplyFrom } from "../mail/reply-plan";
import { mailboxStub } from "../mailbox";
import type { JmapDraftRow } from "../mailbox/jmap-email-rows";
import type { Draft, JmapAccount, RequestState } from "./method-core";

// The outgoing copy is already in Sent, seen and without $draft. Accept only
// changes it already satisfies before releasing the submitted draft version.
const sentKeywords = {
  "keywords/$draft": z.null().optional(),
  "keywords/$seen": z.literal(true).optional(),
  keywords: z.strictObject({ $seen: z.literal(true) }).optional(),
};

export const moveDraftToSent = z.union([
  z.strictObject({
    [`mailboxIds/${DRAFTS_FOLDER_ID}`]: z.null(),
    "mailboxIds/sent": z.literal(true),
    ...sentKeywords,
  }),
  z.strictObject({
    mailboxIds: z.strictObject({ sent: z.literal(true) }),
    ...sentKeywords,
  }),
]);

/** Message headers shared by Email/get and the downloadable draft. */
export function draftHeaders(
  sender: Pick<JmapAccount, "address" | "displayName">,
  draft: JmapDraftRow
) {
  const list = (values: string[]) =>
    values.map((address) => ({ address, name: null }));

  return {
    from: [{ address: sender.address, name: sender.displayName || null }],
    to: list(draft.to ?? []),
    cc: list(draft.cc ?? []),
    bcc: list(draft.bcc ?? []),
    replyTo: draft.replyTo ? list([draft.replyTo]) : [],
    date: draft.updatedAt,
    messageId: null,
    subject: draft.subject ?? "",
    ...draft.thread,
  };
}

export const isStoredDraftId = (id: string) => id.startsWith("drf_");

/**
 * The message a draft answers, in this account, if it can be answered: by
 * a kept draft's source, else the first of its inReplyTo Message-IDs here.
 */
export async function replySource(
  state: RequestState,
  owner: JmapAccount,
  answers: Draft["answers"]
) {
  const stub = mailboxStub(state.context.env, owner.id);

  const candidates = await Promise.all([
    answers.emailId ? stub.getEmail(answers.emailId) : null,
    ...answers.messageIds.map((id) => stub.getEmailByMessageId(id)),
  ]);

  return candidates.find((email) => email && canReplyFrom(email)) ?? null;
}
