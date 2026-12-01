import { and, eq, exists, isNull, ne } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import type { z } from "zod";

import { isAliasTarget } from "../../shared/workspace";
import type { MailboxDelivery } from "../../shared/workspace";
import { can } from "../auth/permissions";
import { mailDomainAllowed, mailDomainRefusal } from "../config/mail-domains";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { uniqueConflict } from "../db/errors";
import { mailboxAccess, mailboxes, teams, users } from "../db/schema";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { createId, mailboxAddressParts } from "../lib/ids";
import { describeIssues } from "../lib/issues";
import { zValidator } from "../lib/validator";
import { runModuleHooks } from "../modules";
import {
  deferWebhookTask,
  mailboxWebhookData,
  queueMailboxWebhookEvent,
  queueUserWebhookEvent,
} from "../webhooks/service";
import { changesAccess } from "./access-changes";
import { createMailboxSchema, updateMailboxSchema } from "./schemas";
import { userTargetRefusal } from "./target-guard";

/**
 * Personal mailboxes are managed with people, team addresses with teams. A
 * personal mailbox is its owner's: whoever changes it must be allowed to act
 * on that person (target-guard.ts). The refusal to answer with, or null.
 */
async function mailboxRefusal(
  c: Context<AppEnv>,
  db: Database,
  mailbox: { ownerUserId: string | null }
) {
  if (!mailbox.ownerUserId) {
    return can(c, "manage_teams") ? null : forbidden(c);
  }

  if (!can(c, "manage_people")) return forbidden(c);
  const refusal = await userTargetRefusal(c, db, [mailbox.ownerUserId]);

  return refusal
    ? apiError(c, refusal.status, refusal.code, refusal.message)
    : null;
}

/**
 * Whether this request may manage an address and what is set on it (a
 * module's auto-reply, forwards): a team's with manage_teams, a person's
 * with manage_people when it may act on that person (target-guard.ts).
 */
export async function mayManageAddress(
  c: Context<AppEnv>,
  db: Database,
  address: { ownerUserId: string | null }
) {
  return !(await mailboxRefusal(c, db, address));
}

async function mailboxOwnership(db: Database, mailboxId: string) {
  const [mailbox] = await db
    .select({ ownerUserId: mailboxes.ownerUserId })
    .from(mailboxes)
    .where(eq(mailboxes.id, mailboxId))
    .limit(1);

  return mailbox ?? null;
}

function forbidden(c: Context<AppEnv>) {
  return apiError(
    c,
    403,
    "FORBIDDEN",
    "You do not have permission to manage this mailbox"
  );
}

async function personExists(db: Database, userId: string) {
  const [person] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return Boolean(person);
}

async function teamExists(db: Database, teamId: string) {
  const [team] = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.id, teamId))
    .limit(1);

  return Boolean(team);
}

/** How an address delivers, as stored: the columns that go together. */
type Delivery = {
  delivery: MailboxDelivery;
  aliasOf: string | null;
  forwardTo: string[] | null;
  catchAll: boolean;
};

/** What a create or update asks for; omitted fields keep `current`. */
type DeliveryInput = {
  delivery?: MailboxDelivery;
  aliasOf?: string | null;
  forwardTo?: string[] | null;
  catchAll?: boolean;
};

/** Why a delivery can't be set, as `resolveDelivery` gives it. */
function deliveryRefusal(refusal: string) {
  return { refusal };
}

/**
 * The delivery to store, or why not. An alias delivers into an inbox or list
 * of the same owner or team; a forward goes to outside addresses only; only
 * an inbox can be its domain's catch-all, one per domain.
 */
async function resolveDelivery(
  db: Database,
  input: DeliveryInput,
  address: {
    id: string | null;
    domain: string;
    ownerUserId: string | null;
    teamId: string | null;
    current: Delivery | null;
  }
) {
  const delivery = input.delivery ?? address.current?.delivery ?? "inbox";

  const aliasOf =
    delivery === "alias"
      ? (input.aliasOf ?? address.current?.aliasOf ?? null)
      : null;

  const forwardTo =
    delivery === "forward"
      ? (input.forwardTo ?? address.current?.forwardTo ?? null)
      : null;

  const catchAll = input.catchAll ?? address.current?.catchAll ?? false;

  if (delivery === "list" && !address.teamId) {
    return deliveryRefusal("Only a team address can be a mailing list");
  }

  if (catchAll && delivery !== "inbox") {
    return deliveryRefusal(
      "Only an address with its own mailbox can be a catch-all"
    );
  }

  if (delivery === "alias") {
    if (!aliasOf || aliasOf === address.id) {
      return deliveryRefusal("Choose the mailbox this alias delivers into");
    }

    const [target] = await db
      .select({
        delivery: mailboxes.delivery,
        ownerUserId: mailboxes.ownerUserId,
        teamId: mailboxes.teamId,
      })
      .from(mailboxes)
      .where(eq(mailboxes.id, aliasOf))
      .limit(1);

    if (
      !target ||
      !isAliasTarget(target.delivery) ||
      target.ownerUserId !== address.ownerUserId ||
      target.teamId !== address.teamId
    ) {
      return deliveryRefusal(
        address.ownerUserId
          ? "An alias delivers into one of the same person's mailboxes"
          : "An alias delivers into one of the same team's addresses"
      );
    }
  }

  if (delivery === "forward") {
    if (!forwardTo?.length) {
      return deliveryRefusal("Add an address to forward to");
    }

    // Mail for the workspace's own domains arrives here again: a loop.
    if (forwardTo.some((destination) => mailDomainAllowed(destination))) {
      return deliveryRefusal("Forward to addresses outside the workspace");
    }
  }

  if (catchAll) {
    const [other] = await db
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(
        and(
          eq(mailboxes.domain, address.domain),
          eq(mailboxes.catchAll, true),
          address.id ? ne(mailboxes.id, address.id) : undefined
        )
      )
      .limit(1);

    if (other) {
      return deliveryRefusal(
        `Another address is the catch-all for ${address.domain}`
      );
    }
  }

  return { delivery: { delivery, aliasOf, forwardTo, catchAll } };
}

/**
 * Announces stored address changes, the one way every change does: the
 * `mailbox.created` or `mailbox.updated` webhook and modules'
 * `mailboxSaved` for each address, then `mailboxAccessChanged` once when
 * someone may have lost access. Deleting goes through
 * `deleteMailboxAddress`. Failures are logged, never undo the change.
 */
export async function announceAddressChanges(
  env: Env,
  changes: {
    created?: readonly string[];
    updated?: readonly string[];
    accessChanged?: boolean;
  }
) {
  const db = createDb(env.DB);
  const created = new Set(changes.created);

  const updated = [...new Set(changes.updated)].filter(
    (id) => !created.has(id)
  );

  const announced = await Promise.all(
    [
      ...[...created].map((id) => ({ id, event: "mailbox.created" as const })),
      ...updated.map((id) => ({ id, event: "mailbox.updated" as const })),
    ].map(async ({ id, event }) => ({
      id,
      event,
      mailbox: await mailboxWebhookData(db, id),
    }))
  );

  for (const { event, mailbox } of announced) {
    if (!mailbox) continue;
    deferWebhookTask((eventId) =>
      queueMailboxWebhookEvent(env, event, mailbox, eventId)
    );
  }

  await Promise.all(announced.map(({ id }) => announceMailboxSaved(env, id)));

  if (changes.accessChanged) await announceMailboxAccessChanged(env);
}

/** Every mailbox a person can open: their own and their teams'. */
export async function accessibleMailboxIds(db: Database, userId: string) {
  const rows = await db
    .select({ id: mailboxAccess.mailboxId })
    .from(mailboxAccess)
    .where(eq(mailboxAccess.userId, userId));

  return rows.map((row) => row.id);
}

/** Lets modules act on a stored address; a failure doesn't undo the save. */
export async function announceMailboxSaved(env: Env, mailboxId: string) {
  try {
    await runModuleHooks("mailboxSaved", env, mailboxId);
  } catch (error) {
    console.error(`A module could not handle saving ${mailboxId}`, error);
  }
}

/**
 * Deletes an address the way the admin API does: its aliases first, each
 * through this same path, then the row, its `mailbox.deleted` webhook and
 * every module's `mailboxDeleted` hook. Repeating it retries the hooks. A
 * person's primary address stays ("primary"): it goes only with them.
 */
export function deleteMailboxAddress(
  env: Env,
  db: Database,
  mailboxId: string
) {
  return deleteAddress(env, db, mailboxId, false);
}

/**
 * Deletes every address of a person who is being erased, their primary
 * one included, as `deleteMailboxAddress` does: "deleted", or "changed"
 * when one changed meanwhile and erasing should be tried again.
 */
export async function deletePersonalAddresses(
  env: Env,
  db: Database,
  userId: string
) {
  // Aliases go with the address they deliver into.
  const owned = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(and(eq(mailboxes.ownerUserId, userId), isNull(mailboxes.aliasOf)));

  const results = await Promise.all(
    owned.map((mailbox) =>
      deleteAddress(env, db, mailbox.id, true).catch((error: Error) => {
        // Its row is gone, so deleting the person again won't find it.
        console.error(
          `Mailbox ${mailbox.id}'s storage wasn't deleted; DELETE /api/admin/mailboxes/${mailbox.id} tries again`
        );
        throw error;
      })
    )
  );

  return results.every((result) => result === "deleted")
    ? "deleted"
    : "changed";
}

async function deleteAddress(
  env: Env,
  db: Database,
  mailboxId: string,
  primaryToo: boolean
): Promise<"deleted" | "primary" | "changed"> {
  const webhookMailbox = await mailboxWebhookData(db, mailboxId);

  if (webhookMailbox?.isPrimary && !primaryToo) return "primary";

  const aliases = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.aliasOf, mailboxId));

  // An alias has no aliases of its own, so this goes one level deep.
  const aliasResults = await Promise.all(
    aliases.map((alias) => deleteAddress(env, db, alias.id, false))
  );

  if (aliasResults.some((result) => result !== "deleted")) return "changed";

  if (webhookMailbox) {
    // D1 is the access authority. Remove it first so no new authenticated
    // request can reach mailbox data while the cross-service cleanup runs.
    // An alias added meanwhile fails this on its foreign key: try again.
    const deleted = await db
      .delete(mailboxes)
      .where(
        and(
          eq(mailboxes.id, mailboxId),
          primaryToo ? undefined : eq(mailboxes.isPrimary, false)
        )
      )
      .returning({ id: mailboxes.id })
      .then(
        (rows) => rows[0],
        () => null
      );

    if (deleted === null) return "changed";

    if (deleted) {
      deferWebhookTask((eventId) =>
        queueMailboxWebhookEvent(
          env,
          "mailbox.deleted",
          webhookMailbox,
          eventId
        )
      );
    } else {
      const [current] = await db
        .select({ isPrimary: mailboxes.isPrimary })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailboxId))
        .limit(1);

      if (current) return current.isPrimary ? "primary" : "changed";
    }
  }

  // Repeating DELETE also retries cleanup if an earlier R2 or DO operation
  // failed after the authoritative D1 row had already been removed.
  await runModuleHooks("mailboxDeleted", env, mailboxId);

  return "deleted";
}

/** The unique index an address in use breaks, as `uniqueConflict` names it. */
export const takenAddress = "mailboxes.domain, mailboxes.local_part";

/** The unique index a second catch-all for a domain breaks. */
const takenCatchAll = "mailboxes.domain";

/**
 * Why an address could not be created: 400 for invalid input, 409 when the
 * address is taken.
 */
export function addressRefusal(status: 400 | 409, refusal: string) {
  return { status, refusal };
}

/**
 * Creates an address the way the admin API does, for `createdByUserId`:
 * the domain must be one of the workspace's, the address unused, and its
 * delivery valid (`resolveDelivery`; an alias has its target's owner or
 * team). Then the `mailbox.created` webhook and every module's
 * `mailboxSaved` hook. Who may create it is the caller's to check.
 */
export async function createMailboxAddress(
  env: Env,
  db: Database,
  request: z.input<typeof createMailboxSchema>,
  createdByUserId: string
) {
  const parsed = createMailboxSchema.safeParse(request);

  if (!parsed.success) {
    return addressRefusal(400, describeIssues(parsed.error.issues));
  }

  const input = parsed.data;

  if (!mailDomainAllowed(input.address)) {
    return addressRefusal(400, mailDomainRefusal());
  }

  if (input.teamId && !(await teamExists(db, input.teamId))) {
    return addressRefusal(400, "Unknown team");
  }

  // The admin route checks the person first; a module's call may not have.
  if (input.ownerUserId && !(await personExists(db, input.ownerUserId))) {
    return addressRefusal(400, "Unknown person");
  }

  const id = createId("mbx");
  const now = new Date();
  const address = mailboxAddressParts(input.address);
  const teamId = input.ownerUserId ? null : input.teamId;

  const resolved = await resolveDelivery(db, input, {
    id: null,
    domain: address.domain,
    ownerUserId: input.ownerUserId,
    teamId,
    current: null,
  });

  if ("refusal" in resolved) return addressRefusal(400, resolved.refusal);

  const { delivery } = resolved;

  const [existingPrimary] = input.ownerUserId
    ? await db
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.ownerUserId, input.ownerUserId),
            eq(mailboxes.isPrimary, true)
          )
        )
        .limit(1)
    : [];

  const taken = await uniqueConflict(
    () =>
      db.insert(mailboxes).values({
        id,
        localPart: address.localPart,
        domain: address.domain,
        displayName: input.displayName,
        ownerUserId: input.ownerUserId,
        teamId,
        ...delivery,
        listPosting: input.listPosting,
        // A person's first address is their primary, and needs a mailbox.
        isPrimary: Boolean(
          input.ownerUserId && !existingPrimary && delivery.delivery === "inbox"
        ),
        createdByUserId,
        createdAt: now,
        updatedAt: now,
      }),
    {
      // The address first: its columns begin with the catch-all's.
      [takenAddress]: "Mailbox address is already in use",
      [takenCatchAll]: `Another address is the catch-all for ${address.domain}`,
    }
  );

  if (taken) return addressRefusal(409, taken);

  await announceAddressChanges(env, { created: [id] });

  return { mailboxId: id };
}

/**
 * Tells modules who may open or send from a mailbox may have changed, after
 * the change is stored: see `hooks.mailboxAccessChanged`. A failure is logged.
 */
export async function announceMailboxAccessChanged(env: Env) {
  try {
    await runModuleHooks("mailboxAccessChanged", env);
  } catch (error) {
    console.error("A module could not handle a mailbox access change", error);
  }
}

export const mailboxAdminRoutes = new Hono<AppEnv>()
  .post(
    "/mailboxes",
    changesAccess,
    zValidator("json", createMailboxSchema),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);

      const refused = await mailboxRefusal(c, db, {
        ownerUserId: input.ownerUserId,
      });

      if (refused) return refused;

      const created = await createMailboxAddress(
        c.env,
        db,
        input,
        c.get("user").id
      );

      if ("refusal" in created) {
        return apiError(
          c,
          created.status,
          created.status === 409 ? "CONFLICT" : "BAD_REQUEST",
          created.refusal
        );
      }

      return c.json({ ok: true as const, mailboxId: created.mailboxId }, 201);
    }
  )
  .patch(
    "/mailboxes/:id",
    changesAccess,
    zValidator("json", updateMailboxSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const mailboxId = c.req.param("id");
      const input = c.req.valid("json");

      const [mailbox] = await db
        .select({
          id: mailboxes.id,
          domain: mailboxes.domain,
          ownerUserId: mailboxes.ownerUserId,
          teamId: mailboxes.teamId,
          isPrimary: mailboxes.isPrimary,
          delivery: mailboxes.delivery,
          aliasOf: mailboxes.aliasOf,
          forwardTo: mailboxes.forwardTo,
          catchAll: mailboxes.catchAll,
        })
        .from(mailboxes)
        .where(eq(mailboxes.id, mailboxId))
        .limit(1);

      if (!mailbox) return apiError(c, 404, "NOT_FOUND", "Mailbox not found");
      const refused = await mailboxRefusal(c, db, mailbox);

      if (refused) return refused;

      if (mailbox.ownerUserId && input.teamId) {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "Personal mailbox access follows its owner"
        );
      }

      if (input.teamId && !(await teamExists(db, input.teamId))) {
        return apiError(c, 400, "BAD_REQUEST", "Unknown team");
      }

      const resolved = await resolveDelivery(db, input, {
        id: mailbox.id,
        domain: mailbox.domain,
        ownerUserId: mailbox.ownerUserId,
        teamId: input.teamId ?? mailbox.teamId,
        current: mailbox,
      });

      if ("refusal" in resolved) {
        return apiError(c, 400, "BAD_REQUEST", resolved.refusal);
      }

      const { delivery } = resolved;

      if (mailbox.isPrimary && delivery.delivery !== "inbox") {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "A primary address keeps its own mailbox"
        );
      }

      if (delivery.delivery === "alias" || delivery.delivery === "forward") {
        const [alias] = await db
          .select({ id: mailboxes.id })
          .from(mailboxes)
          .where(eq(mailboxes.aliasOf, mailboxId))
          .limit(1);

        if (alias) {
          return apiError(
            c,
            409,
            "CONFLICT",
            "Aliases deliver into this address; delete them first"
          );
        }
      }

      const now = new Date();

      // An address moving to another team takes its aliases along: an alias
      // delivers only into an address of its own team.
      const movedAliases =
        input.teamId && input.teamId !== mailbox.teamId
          ? await db
              .select({ id: mailboxes.id })
              .from(mailboxes)
              .where(eq(mailboxes.aliasOf, mailboxId))
          : [];

      // Another address may have become the domain's catch-all meanwhile.
      const taken = await uniqueConflict(
        () =>
          db.batch([
            db
              .update(mailboxes)
              .set({
                // Drizzle leaves the columns of omitted (undefined) fields unchanged.
                displayName: input.displayName,
                teamId: input.teamId,
                ...delivery,
                listPosting: input.listPosting,
                updatedAt: now,
              })
              .where(eq(mailboxes.id, mailboxId)),
            ...movedAliases.map((alias) =>
              db
                .update(mailboxes)
                .set({ teamId: input.teamId, updatedAt: now })
                .where(eq(mailboxes.id, alias.id))
            ),
          ]),
        {
          [takenCatchAll]: `Another address is the catch-all for ${mailbox.domain}`,
        }
      );

      if (taken) return apiError(c, 409, "CONFLICT", taken);

      // Moving a team address moves who may open it, and an address that
      // stops being a mailbox (now a list, an alias or a forward) has no one
      // left who may (the mailbox_access view lists only mailboxes).
      await announceAddressChanges(c.env, {
        updated: [mailboxId, ...movedAliases.map((alias) => alias.id)],
        accessChanged: Boolean(
          (input.teamId && input.teamId !== mailbox.teamId) ||
          (mailbox.delivery === "inbox" && delivery.delivery !== "inbox")
        ),
      });

      return c.json({ ok: true as const });
    }
  )
  .post("/mailboxes/:id/primary", changesAccess, async (c) => {
    const db = createDb(c.env.DB);
    const mailboxId = c.req.param("id");

    const [mailbox] = await db
      .select({
        ownerUserId: mailboxes.ownerUserId,
        isPrimary: mailboxes.isPrimary,
        delivery: mailboxes.delivery,
      })
      .from(mailboxes)
      .where(eq(mailboxes.id, mailboxId))
      .limit(1);

    if (!mailbox) return apiError(c, 404, "NOT_FOUND", "Mailbox not found");
    const refused = await mailboxRefusal(c, db, mailbox);

    if (refused) return refused;

    const { ownerUserId } = mailbox;

    if (!ownerUserId) {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "Shared mailbox cannot be primary"
      );
    }

    if (mailbox.isPrimary) return c.json({ ok: true as const });

    if (mailbox.delivery !== "inbox") {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "Only an address with its own mailbox can be primary"
      );
    }

    const now = new Date();

    const targetExists = exists(
      db
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.id, mailboxId),
            eq(mailboxes.ownerUserId, ownerUserId)
          )
        )
    );

    const [previousPrimaryRows, , promoted] = await db.batch([
      db
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.ownerUserId, ownerUserId),
            eq(mailboxes.isPrimary, true)
          )
        )
        .limit(1),
      db
        .update(mailboxes)
        .set({ isPrimary: false, updatedAt: now })
        .where(
          and(
            eq(mailboxes.ownerUserId, ownerUserId),
            eq(mailboxes.isPrimary, true),
            targetExists
          )
        ),
      db
        .update(mailboxes)
        .set({ isPrimary: true, updatedAt: now })
        .where(
          and(
            eq(mailboxes.id, mailboxId),
            eq(mailboxes.ownerUserId, ownerUserId)
          )
        )
        .returning({ id: mailboxes.id }),
      db
        .update(users)
        .set({ updatedAt: now })
        .where(and(eq(users.id, ownerUserId), targetExists)),
    ]);

    if (promoted.length === 0) {
      return apiError(c, 404, "NOT_FOUND", "Mailbox not found");
    }

    deferWebhookTask((eventId) =>
      queueUserWebhookEvent(c.env, "user.updated", ownerUserId, eventId)
    );

    const changedMailboxIds = new Set(
      [previousPrimaryRows[0]?.id, mailboxId].filter((id): id is string =>
        Boolean(id)
      )
    );

    await announceAddressChanges(c.env, { updated: [...changedMailboxIds] });

    return c.json({ ok: true as const });
  })
  .delete("/mailboxes/:id", changesAccess, async (c) => {
    const db = createDb(c.env.DB);
    const mailboxId = c.req.param("id");
    const ownership = await mailboxOwnership(db, mailboxId);

    if (ownership) {
      const refused = await mailboxRefusal(c, db, ownership);

      if (refused) return refused;
    }

    const result = await deleteMailboxAddress(c.env, db, mailboxId);

    if (result !== "deleted") {
      return apiError(
        c,
        409,
        "CONFLICT",
        result === "primary"
          ? "Primary mailbox cannot be deleted"
          : "Mailbox changed; try deleting it again"
      );
    }

    return c.json({ ok: true as const, mailboxId });
  });
