import { and, eq, isNull, ne } from "drizzle-orm";

import { avatarObjectKey } from "../auth/avatar";
import type { Database } from "../db/client";
import {
  accessLinks,
  mailboxes,
  oidcClients,
  samlApplications,
  teams,
  users,
  webhookEndpoints,
} from "../db/schema";
import { deleteStoredImage } from "../lib/stored-image";
import { runModuleHooks } from "../modules";
import {
  deferWebhookTask,
  queueUserDeletedEvent,
  userWebhookData,
} from "../webhooks/service";
import { deletePersonalAddresses } from "./mailbox-routes";

/**
 * Deletes a disabled person for good, for `actorId`, who may act on them
 * (the route checks). First every module's `personErased` hook, then their
 * addresses (through `mailboxDeleted`, with their webhooks), then their
 * row, whose foreign keys take their sessions, passkeys, grants and team
 * memberships with it. What they made for the workspace (teams, team
 * addresses, apps, webhooks, others' invitations) stays, as the actor's.
 *
 * A module that fails stops it before anything of core's goes, so trying
 * again is safe. "changed": they are no longer disabled, or an address of
 * theirs changed meanwhile; try again.
 */
export async function erasePerson(
  env: Env,
  db: Database,
  userId: string,
  actorId: string
) {
  const [target] = await db
    .select({ status: users.status, avatarId: users.avatarId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (target?.status !== "disabled") return "not disabled" as const;

  // As webhooks knew them, read while their primary address still exists.
  const webhookUser = await userWebhookData(db, userId);

  try {
    await runModuleHooks("personErased", env, userId);
  } catch (error) {
    console.error(`A module could not erase ${userId}`, error);

    return "module failed" as const;
  }

  try {
    if ((await deletePersonalAddresses(env, db, userId)) !== "deleted") {
      return "changed" as const;
    }
  } catch (error) {
    console.error(`A module could not delete ${userId}'s mailboxes`, error);

    return "module failed" as const;
  }

  const deleted = await db
    .batch([
      // Others' invitations and recovery links they made; theirs go with them.
      db
        .update(accessLinks)
        .set({ createdByUserId: actorId })
        .where(
          and(
            eq(accessLinks.createdByUserId, userId),
            ne(accessLinks.userId, userId)
          )
        ),
      db
        .update(mailboxes)
        .set({ createdByUserId: actorId })
        .where(eq(mailboxes.createdByUserId, userId)),
      db
        .update(teams)
        .set({ createdByUserId: actorId })
        .where(eq(teams.createdByUserId, userId)),
      db
        .update(oidcClients)
        .set({ createdByUserId: actorId })
        .where(eq(oidcClients.createdByUserId, userId)),
      db
        .update(samlApplications)
        .set({ createdByUserId: actorId })
        .where(eq(samlApplications.createdByUserId, userId)),
      // An endpoint's mailboxes' mail followed its saver's access: theirs is
      // gone, and the actor's must not take its place. Others stay.
      db
        .delete(webhookEndpoints)
        .where(
          and(
            eq(webhookEndpoints.createdByUserId, userId),
            isNull(webhookEndpoints.managedBy),
            ne(webhookEndpoints.mailboxIds, [])
          )
        ),
      db
        .update(webhookEndpoints)
        .set({ createdByUserId: actorId })
        .where(eq(webhookEndpoints.createdByUserId, userId)),
      db
        .delete(users)
        .where(and(eq(users.id, userId), eq(users.status, "disabled")))
        .returning({ id: users.id }),
    ] as const)
    // An address of theirs added since fails the row's foreign key.
    .then((results) => results[7].length > 0)
    .catch((cause: unknown) => {
      console.error(`Could not delete ${userId}`, cause);

      return false;
    });

  if (!deleted) return "changed" as const;

  if (webhookUser) {
    deferWebhookTask((eventId) =>
      queueUserDeletedEvent(env, webhookUser, eventId)
    );
  }

  // They're deleted either way; a picture left behind is only logged.
  if (target.avatarId) {
    await deleteStoredImage(
      env,
      avatarObjectKey(userId, target.avatarId)
    ).catch((error: Error) => {
      console.error(`Could not delete ${userId}'s picture`, error);
    });
  }

  return "erased" as const;
}
