import {
  normalizeEmail,
  normalizeMailboxAddress,
} from "@open-workspace/core/module";

import type { ReplyAction, ReplyPlan } from "../../shared/mail";
import type { MailAddress } from "../mailbox/model";
import type { Email } from "../mailbox/schema";
import { dedupeRecipientFields } from "./recipients";

export type {
  ReplyAction,
  ReplyActionMode,
  ReplyPlan,
} from "../../shared/mail";

/**
 * The configured address for this recipient, including plus addressing.
 * An exact address wins over its plus base, as it does during delivery.
 */
function ownMailboxAddress(
  address: string,
  own: ReadonlySet<string>,
  deliveredTo: string | null = null
) {
  const normalized = normalizeMailboxAddress(address);

  if (own.has(normalized) || normalized === deliveredTo) return normalized;
  const at = normalized.lastIndexOf("@");
  const plus = normalized.indexOf("+");

  if (plus <= 0 || plus >= at) return null;
  const base = normalized.slice(0, plus) + normalized.slice(at);

  return own.has(base) ? base : null;
}

/** Each address once, leaving out the mailbox's own. */
function uniqueAddresses(
  values: MailAddress[],
  isOwn: (address: string) => boolean
) {
  const result = new Set<string>();

  for (const value of values) {
    const normalized = normalizeEmail(value.address);

    if (normalized && !isOwn(normalized)) {
      result.add(normalized);
    }
  }

  return [...result];
}

function without(values: string[], excluded: string[]) {
  const blocked = new Set(excluded.map(normalizeEmail));

  return values.filter((value) => !blocked.has(normalizeEmail(value)));
}

type ReplySource = Pick<
  Email,
  | "direction"
  | "envelopeTo"
  | "messageIdHeader"
  | "transportState"
  | "fromJson"
  | "replyToJson"
  | "toJson"
  | "ccJson"
  | "bccJson"
  | "listId"
  | "listPostAddress"
>;

export function canReplyFrom(
  email: Pick<ReplySource, "direction" | "messageIdHeader" | "transportState">
) {
  if (email.direction === "incoming") return true;

  return Boolean(email.messageIdHeader) && email.transportState === "submitted";
}

/**
 * How a message can be answered from a mailbox. `ownAddresses` are all of
 * the mailbox's addresses (the one replies come from, its own and its
 * aliases'); none of them, nor a plus address of one, is a recipient.
 */
export function buildReplyPlan(
  ownAddresses: readonly string[],
  email: ReplySource
) {
  const own = new Set(
    ownAddresses.map((address) => normalizeMailboxAddress(address))
  );

  // A catch-all owns the exact delivery address for this reply. A list's
  // envelope can instead be the address everyone should reply to.
  const deliveredTo =
    email.direction === "incoming" && !email.listId && email.envelopeTo
      ? normalizeMailboxAddress(email.envelopeTo)
      : null;

  const isOwn = (address: string) =>
    Boolean(ownMailboxAddress(address, own, deliveredTo));

  if (email.direction === "outgoing") {
    const to = uniqueAddresses(email.toJson, isOwn);
    const cc = without(uniqueAddresses(email.ccJson, isOwn), to);
    const participants = [...to, ...cc];

    // With no other visible recipients, continue to the original destinations
    // in their original fields (a note to self or a blind mailing).
    const recipients = participants.length
      ? { to, cc }
      : dedupeRecipientFields({
          to: email.toJson.map((item) => item.address),
          cc: email.ccJson.map((item) => item.address),
          bcc: email.bccJson.map((item) => item.address),
        });

    const actions: ReplyAction[] = canReplyFrom(email)
      ? [{ mode: "continue", label: "Continue", ...recipients }]
      : [];

    return {
      defaultMode: "continue",
      isGroup: participants.length > 1,
      participants,
      actions,
    } satisfies ReplyPlan;
  }

  // List managers commonly rewrite Reply-To to the list itself. A private
  // reply must still target the actual author; List-Post is handled separately.
  const replyTargets = uniqueAddresses(
    email.listId
      ? email.fromJson
      : email.replyToJson.length
        ? email.replyToJson
        : email.fromJson,
    isOwn
  );

  const visibleParticipants = uniqueAddresses(
    [...email.fromJson, ...email.toJson, ...email.ccJson],
    isOwn
  );

  const replyAllParticipants = uniqueAddresses(
    [
      ...(email.listId
        ? email.fromJson
        : email.replyToJson.length
          ? email.replyToJson
          : email.fromJson),
      ...email.toJson,
      ...email.ccJson,
    ],
    isOwn
  );

  const visibleIsGroup =
    Boolean(email.listId) || replyAllParticipants.length > 1;

  const visibleRecipients = [...email.toJson, ...email.ccJson].some(
    (recipient) => isOwn(recipient.address)
  );

  const undisclosedLocalRecipient = !email.listId && !visibleRecipients;
  const isGroup = visibleIsGroup && !undisclosedLocalRecipient;

  const actions: ReplyAction[] = [
    {
      mode: "reply",
      label: "Reply",
      to: replyTargets,
      cc: [],
    },
  ];

  const listTargets = uniqueAddresses(
    email.listPostAddress
      ? [{ address: email.listPostAddress, name: null }]
      : [],
    isOwn
  ).slice(0, 1);

  if (!email.listId && visibleIsGroup) {
    actions.push({
      mode: "reply_all",
      label: "Reply all",
      to: replyTargets,
      cc: without(replyAllParticipants, replyTargets),
    });
  }

  if (email.listId && listTargets.length) {
    actions.push({
      mode: "reply_list",
      label: "Reply to list",
      to: listTargets,
      cc: [],
    });
  }

  return {
    defaultMode: listTargets.length
      ? "reply_list"
      : email.listId
        ? "reply"
        : undisclosedLocalRecipient
          ? "reply"
          : isGroup
            ? "reply_all"
            : "reply",
    isGroup,
    participants: undisclosedLocalRecipient
      ? replyTargets
      : visibleParticipants,
    actions,
  } satisfies ReplyPlan;
}

/** Prefer the delivery envelope. Imported mail can identify its mailbox by To/Cc instead. */
export function replyAlias<Alias extends { address: string }>(
  source: Pick<
    Email,
    "direction" | "envelopeTo" | "fromJson" | "toJson" | "ccJson"
  >,
  mailboxAddress: string,
  aliases: readonly Alias[]
) {
  if (!aliases.length) return null;

  const own = new Set(
    [mailboxAddress, ...aliases.map((alias) => alias.address)].map(
      normalizeMailboxAddress
    )
  );

  const address =
    source.direction === "outgoing"
      ? source.fromJson[0]?.address
      : source.envelopeTo;

  let matched = address ? ownMailboxAddress(address, own) : null;

  if (source.direction === "incoming" && !source.envelopeTo) {
    // A primary address alongside an alias is ambiguous too.
    for (const recipient of [...source.toJson, ...source.ccJson]) {
      const candidate = ownMailboxAddress(recipient.address, own);

      if (!candidate) continue;

      if (matched && matched !== candidate) return null;
      matched = candidate;
    }
  }

  return aliases.find((alias) => alias.address === matched) ?? null;
}
