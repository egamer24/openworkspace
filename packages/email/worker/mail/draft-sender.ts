import type { Email } from "../mailbox/schema";
import { mailboxAliases } from "./outgoing-context";
import { canReplyFrom, replyAlias } from "./reply-plan";

type Sender = { address: string; displayName: string };

type Mailbox = Sender & { id: string };

type Parent = Pick<
  Email,
  | "direction"
  | "envelopeTo"
  | "fromJson"
  | "toJson"
  | "ccJson"
  | "transportState"
  | "messageIdHeader"
>;

export type DraftSenders = { primary: Sender; aliases: Sender[] };

export async function mailboxDraftSenders(db: D1Database, owner: Mailbox) {
  const { address, displayName } = owner;

  return {
    primary: { address, displayName },
    aliases: await mailboxAliases(db, owner.id),
  } satisfies DraftSenders;
}

/** A forward or a new message has no reply parent and uses the mailbox address. */
export function draftSender(
  senders: DraftSenders,
  parent: Parent | null | undefined
) {
  return (
    (parent &&
      canReplyFrom(parent) &&
      replyAlias(parent, senders.primary.address, senders.aliases)) ||
    senders.primary
  );
}

/** A batch of drafts without reply parents needs no alias lookup. */
export function draftSenderResolver(env: Env, owner: Mailbox) {
  let senders: Promise<DraftSenders> | undefined;

  return async (parent: Parent | null | undefined) => {
    if (!parent) return owner;
    senders ??= mailboxDraftSenders(env.DB, owner);

    return draftSender(await senders, parent);
  };
}
