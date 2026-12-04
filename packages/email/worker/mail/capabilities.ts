import { apiError, can, createDb } from "@open-workspace/core/module";
import type { AppEnv } from "@open-workspace/core/module";
import type { Context } from "hono";

import { mayManageAddress } from "../admin/mailbox-routes";
import { accessibleMailbox } from "./access";

/**
 * Who may do what with a mailbox, in one place, so every route (and JMAP)
 * answers the same and the app can hide what the Worker would refuse.
 *
 * - Read: anyone `accessibleMailbox` lets in.
 * - Send, and delete for good: send access.
 * - Organize the mailbox itself (folders, rules, AI sorting, blocked and
 *   trusted senders): its owner for
 *   a person's own mailbox; for a shared inbox, which these act on for
 *   everyone, people who manage teams.
 * - Configure the address (auto-reply, forwards): its owner for their own
 *   mailbox, and whoever may manage the address in core (mayManageAddress).
 */

/** Whether `mailbox` (as accessibleMailbox returns it) may be organized by this request. */
export function mayOrganizeMailbox(
  c: Context<AppEnv>,
  mailbox: { ownerUserId: string | null }
) {
  return mailbox.ownerUserId !== null || can(c, "manage_teams");
}

/**
 * The refusal for changing how a mailbox is organized (its folders, rules,
 * AI sorting, and the senders it blocks or trusts) without the right, or
 * null.
 */
export async function organizeRefusal(c: Context<AppEnv>, mailboxId: string) {
  const access = await accessibleMailbox(c, mailboxId, "read");

  if (!access) {
    return apiError(c, 403, "FORBIDDEN", "Mailbox access is required");
  }

  return mayOrganizeMailbox(c, access)
    ? null
    : apiError(
        c,
        403,
        "FORBIDDEN",
        "Only people who manage teams can change a shared inbox's folders, rules, AI sorting and blocked or trusted senders"
      );
}

/** Whether this request may change what is set on an address (auto-reply, forwards). */
export function mayConfigureAddress(
  c: Context<AppEnv>,
  address: { ownerUserId: string | null }
) {
  if (
    address.ownerUserId !== null &&
    address.ownerUserId === c.get("user").id
  ) {
    return Promise.resolve(true);
  }

  return mayManageAddress(c, createDb(c.env.DB), address);
}
