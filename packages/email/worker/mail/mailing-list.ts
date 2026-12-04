import {
  createDb,
  emailDomain,
  normalizeEmail,
  normalizeAddress,
} from "@open-workspace/core/module";
import { teamMembership, users } from "@open-workspace/core/schema";
import { and, eq, sql } from "drizzle-orm";

import type { ListPostingPolicy } from "../../shared/addresses";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxAccess, mailboxes } from "../db/schema";
import { parseInboundAuthentication } from "./auth-headers";
import { rawFromAddress, rawHeaderText } from "./inbound";

export type MailingList = {
  id: string;
  /** The list's own address, not an alias or plus address mail came by. */
  address: string;
  teamId: string;
  listPosting: ListPostingPolicy;
};

/** The primary mailbox of each active member: where their copy lands. */
async function memberMailboxIds(db: D1Database, teamId: string) {
  const rows = await createDb(db)
    .selectDistinct({ id: mailboxes.id })
    .from(teamMembership)
    .innerJoin(
      users,
      and(eq(users.id, teamMembership.userId), eq(users.status, "active"))
    )
    .innerJoin(
      mailboxes,
      and(
        eq(mailboxes.ownerUserId, teamMembership.userId),
        eq(mailboxes.isPrimary, true)
      )
    )
    .where(eq(teamMembership.teamId, teamId));

  return rows.map((row) => row.id);
}

/**
 * The verified sender of a message, when its From domain passed DMARC at
 * Cloudflare. Anything else may be forged and grants no posting rights.
 */
async function verifiedSender(rawMime: ArrayBuffer) {
  const from = await rawFromAddress(rawMime);

  if (!from) return null;

  const authentication = parseInboundAuthentication({
    raw: rawHeaderText(rawMime),
    fromAddress: from,
  });

  const sender = normalizeEmail(from);

  return authentication.dmarc?.result === "pass" &&
    authentication.dmarc.headerFrom === emailDomain(sender)
    ? sender
    : null;
}

async function mayPost(
  db: D1Database,
  list: MailingList,
  rawMime: ArrayBuffer
) {
  if (list.listPosting === "anyone") return true;
  const sender = await verifiedSender(rawMime);

  if (!sender) return false;
  const orm = createDb(db);

  const [mailbox] = await orm
    .select({ id: mailboxes.id, aliasOf: mailboxes.aliasOf })
    .from(mailboxes)
    .where(sql`${mailboxAddressSql} = ${sender}`)
    .limit(1);

  if (!mailbox) return false;

  if (list.listPosting === "workspace") return true;

  // Members post from any address they may send from.
  const [member] = await orm
    .select({ userId: mailboxAccess.userId })
    .from(mailboxAccess)
    .innerJoin(
      teamMembership,
      and(
        eq(teamMembership.userId, mailboxAccess.userId),
        eq(teamMembership.teamId, list.teamId)
      )
    )
    .where(
      and(
        // Posting from an alias counts as posting from its mailbox.
        eq(mailboxAccess.mailboxId, mailbox.aliasOf ?? mailbox.id),
        eq(mailboxAccess.canSend, true)
      )
    )
    .limit(1);

  return Boolean(member);
}

/**
 * Who gets mail sent to a team's mailing list: each member's own mailbox,
 * with the list's address to mark the copies by (whichever of its
 * addresses the mail was sent to). Null when the post is refused, which
 * this says to the sender. The copies never leave the workspace.
 */
export async function listRecipients(input: {
  env: Env;
  list: MailingList;
  message: { setReject(reason: string): void };
  raw: ArrayBuffer;
}) {
  const { env, list, message, raw } = input;
  const listAddress = normalizeAddress(list.address);

  if (!(await mayPost(env.DB, list, raw))) {
    message.setReject(`You are not allowed to post to ${listAddress}`);

    return null;
  }

  const targets = await memberMailboxIds(env.DB, list.teamId);

  // No one would get it: say so rather than accept and lose it.
  if (!targets.length) {
    message.setReject(`${listAddress} has no members`);

    return null;
  }

  return { targets, listAddress };
}
