import { queueWebhookEvent } from "@open-workspace/core/module";
import type { Database } from "@open-workspace/core/module";
import { eq } from "drizzle-orm";

import { mailboxAddressSql, mailboxKind } from "../db/mailboxes";
import { mailboxAccess, mailboxes } from "../db/schema";

/** An address as the `mailbox.*` webhooks carry it, with who may open it. */
export async function mailboxWebhookData(db: Database, mailboxId: string) {
  const [mailbox, members] = await Promise.all([
    db
      .select({
        id: mailboxes.id,
        address: mailboxAddressSql,
        displayName: mailboxes.displayName,
        ownerUserId: mailboxes.ownerUserId,
        teamId: mailboxes.teamId,
        delivery: mailboxes.delivery,
        isPrimary: mailboxes.isPrimary,
        aliasOf: mailboxes.aliasOf,
        forwardTo: mailboxes.forwardTo,
        catchAll: mailboxes.catchAll,
        domain: mailboxes.domain,
        createdAt: mailboxes.createdAt,
        updatedAt: mailboxes.updatedAt,
      })
      .from(mailboxes)
      .where(eq(mailboxes.id, mailboxId))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({
        userId: mailboxAccess.userId,
        canSend: mailboxAccess.canSend,
      })
      .from(mailboxAccess)
      .where(eq(mailboxAccess.mailboxId, mailboxId)),
  ]);

  return mailbox
    ? {
        ...mailbox,
        kind: mailboxKind(mailbox.ownerUserId),
        createdAt: mailbox.createdAt.toISOString(),
        updatedAt: mailbox.updatedAt.toISOString(),
        members,
      }
    : null;
}

export async function queueMailboxWebhookEvent(
  env: Env,
  eventType: "mailbox.created" | "mailbox.updated" | "mailbox.deleted",
  mailbox: NonNullable<Awaited<ReturnType<typeof mailboxWebhookData>>>,
  eventId: string
) {
  await queueWebhookEvent(env, {
    eventId,
    eventType,
    occurredAt: Date.now(),
    source: { kind: "data", data: { mailbox } },
  });
}
