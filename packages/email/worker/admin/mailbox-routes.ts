import {
  apiError,
  can,
  effectivePermissions,
  changesAccess,
  createDb,
  createId,
  deferWebhookTask,
  describeIssues,
  domainAllowed,
  domainRefusal,
  addressParts,
  oauthScope,
  oauthScopeAnyOf,
  queueUserWebhookEvent,
  requireAuth,
  uniqueConflict,
  userTargetRefusal,
  workspaceDomains,
  zValidator,
} from "@open-workspace/core/module";
import type { AppEnv, Database } from "@open-workspace/core/module";
import { teams, users } from "@open-workspace/core/schema";
import { PEOPLE_READ_SCOPE } from "@open-workspace/core/shared";
import { and, desc, eq, exists, isNull, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { z } from "zod";

import { isAliasTarget } from "../../shared/addresses";
import type { MailboxDelivery } from "../../shared/addresses";
import { forgetBackupHashes } from "../backups/mail-backup";
import {
  mailboxAddressSql,
  mailboxKind,
  mailboxKindOrderSql,
} from "../db/mailboxes";
import { mailboxAccess, mailboxes } from "../db/schema";
import { addForwardDestinations } from "../mail/forward-destinations";
import { deleteMailboxStorage } from "../mail/mailbox-deletion";
import { unlistedMailboxDomains } from "../mail/unlisted-domains";
import { createMailboxSchema, updateMailboxSchema } from "./address-schemas";
import {
  mailboxWebhookData,
  queueMailboxWebhookEvent,
} from "./address-webhooks";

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
    if (forwardTo.some((destination) => domainAllowed(destination))) {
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
 * `mailbox.created` or `mailbox.updated` webhook for each address, and what
 * follows a saved one (`mailboxSaved`). Deleting goes through
 * `deleteMailboxAddress`. Failures are logged, never undo the change.
 */
export async function announceAddressChanges(
  env: Env,
  changes: {
    created?: readonly string[];
    updated?: readonly string[];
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

  await Promise.all(announced.map(({ id }) => mailboxSaved(env, id)));
}

/** Every mailbox a person can open: their own and their teams'. */
export async function accessibleMailboxIds(db: Database, userId: string) {
  const rows = await db
    .select({ id: mailboxAccess.mailboxId })
    .from(mailboxAccess)
    .where(eq(mailboxAccess.userId, userId));

  return rows.map((row) => row.id);
}

/**
 * What follows a stored address: a forward's destinations are asked to
 * confirm, and its next backup is taken in full (its name or delivery may
 * have changed). A failure doesn't undo the save.
 */
export async function mailboxSaved(env: Env, mailboxId: string) {
  try {
    await Promise.all([
      addForwardDestinations(env, mailboxId),
      forgetBackupHashes(env, mailboxId),
    ]);
  } catch (error) {
    console.error(`Could not follow up on saving ${mailboxId}`, error);
  }
}

/**
 * Deletes an address the way the admin API does: its aliases first, each
 * through this same path, then the row, its `mailbox.deleted` webhook and
 * its stored mail (`deleteMailboxStorage`). Repeating it retries that. A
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
  await deleteMailboxStorage(env, mailboxId);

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

  if (!domainAllowed(input.address)) {
    return addressRefusal(400, domainRefusal());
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
  const address = addressParts(input.address);

  // Someone else's sign-in is theirs, even without a mailbox at it.
  const [signsInHere] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.email, `${address.localPart}@${address.domain}`),
        input.ownerUserId ? ne(users.id, input.ownerUserId) : undefined
      )
    )
    .limit(1);

  if (signsInHere) {
    return addressRefusal(409, "Someone else signs in with this address");
  }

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

  // A person's first address is their primary, and needs a mailbox.
  const isPrimary = Boolean(
    input.ownerUserId && !existingPrimary && delivery.delivery === "inbox"
  );

  const signInEmail = `${address.localPart}@${address.domain}`;
  let signInChanged = false;

  const taken = await uniqueConflict(
    async () => {
      const insert = db.insert(mailboxes).values({
        id,
        localPart: address.localPart,
        domain: address.domain,
        displayName: input.displayName,
        ownerUserId: input.ownerUserId,
        teamId,
        ...delivery,
        listPosting: input.listPosting,
        isPrimary,
        createdByUserId,
        createdAt: now,
        updatedAt: now,
      });

      if (!isPrimary || !input.ownerUserId) return insert;

      // Their primary address is the one they sign in with.
      const [, signIn] = await db.batch([
        insert,
        db
          .update(users)
          .set({ email: signInEmail, updatedAt: now })
          .where(
            and(eq(users.id, input.ownerUserId), ne(users.email, signInEmail))
          )
          .returning({ id: users.id }),
      ] as const);

      signInChanged = signIn.length > 0;
    },
    {
      // The address first: its columns begin with the catch-all's.
      [takenAddress]: "Mailbox address is already in use",
      [takenCatchAll]: `Another address is the catch-all for ${address.domain}`,
      "users.email": "Email address is already in use",
    }
  );

  if (taken) return addressRefusal(409, taken);
  const { ownerUserId } = input;

  if (signInChanged && ownerUserId) {
    deferWebhookTask((eventId) =>
      queueUserWebhookEvent(env, "user.updated", ownerUserId, eventId)
    );
  }

  await announceAddressChanges(env, { created: [id] });

  return { mailboxId: id };
}

/**
 * Personal addresses are managed with people, team addresses with teams.
 * Reading them needs only the person to manage either: an app's token sees
 * them with people.read, as it sees the people (core's /admin/state).
 */
const managesAddresses = createMiddleware<AppEnv>(async (c, next) => {
  const manages =
    c.req.method === "GET"
      ? effectivePermissions(c.get("user")).some(
          (permission) =>
            permission === "manage_people" || permission === "manage_teams"
        )
      : can(c, "manage_people") || can(c, "manage_teams");

  if (!manages) {
    return apiError(
      c,
      403,
      "FORBIDDEN",
      "You do not have permission to manage this"
    );
  }

  await next();
});

export const mailboxAdminRoutes = new Hono<AppEnv>()
  .use("/mailboxes", requireAuth, managesAddresses)
  .use("/mailboxes/*", requireAuth, managesAddresses)
  // Reading them is part of seeing the workspace; changing one is a
  // person's (admin.people) or a team's (admin.teams), as the routes check.
  .on("GET", "/mailboxes", oauthScope(PEOPLE_READ_SCOPE))
  .on(
    ["POST", "PATCH", "DELETE"],
    ["/mailboxes", "/mailboxes/*"],
    oauthScopeAnyOf("admin.people", "admin.teams")
  )
  .get("/mailboxes", async (c) => {
    const db = createDb(c.env.DB);

    const [rows, unlistedDomains] = await Promise.all([
      db
        .select({
          id: mailboxes.id,
          address: mailboxAddressSql,
          displayName: mailboxes.displayName,
          ownerUserId: mailboxes.ownerUserId,
          teamId: mailboxes.teamId,
          delivery: mailboxes.delivery,
          listPosting: mailboxes.listPosting,
          isPrimary: mailboxes.isPrimary,
          aliasOf: mailboxes.aliasOf,
          forwardTo: mailboxes.forwardTo,
          catchAll: mailboxes.catchAll,
          domain: mailboxes.domain,
          createdByUserId: mailboxes.createdByUserId,
          createdAt: mailboxes.createdAt,
          updatedAt: mailboxes.updatedAt,
        })
        .from(mailboxes)
        .orderBy(
          mailboxKindOrderSql,
          desc(mailboxes.isPrimary),
          mailboxes.displayName
        ),
      unlistedMailboxDomains(c.env.DB),
    ]);

    return c.json({
      ok: true as const,
      mailboxes: rows.map((mailbox) => ({
        ...mailbox,
        kind: mailboxKind(mailbox.ownerUserId),
      })),
      /** The workspace's domains, primary first: where new addresses may go. */
      domains: workspaceDomains(),
      /**
       * Domains of existing addresses that `domains` no longer lists. Those
       * addresses keep working; no new address can be created on them.
       */
      unlistedDomains,
    });
  })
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

      await announceAddressChanges(c.env, {
        updated: [mailboxId, ...movedAliases.map((alias) => alias.id)],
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

    let promoted: { id: string }[] = [];

    const taken = await uniqueConflict(
      async () => {
        [, promoted] = await db.batch([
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
          // Their primary address is the one they sign in with.
          db
            .update(users)
            .set({
              email: sql`(select ${mailboxAddressSql} from ${mailboxes} where ${mailboxes.id} = ${mailboxId})`,
              updatedAt: now,
            })
            .where(and(eq(users.id, ownerUserId), targetExists)),
        ]);
      },
      { "users.email": "Someone else signs in with this address" }
    );

    if (taken) return apiError(c, 409, "CONFLICT", taken);

    if (promoted.length === 0) {
      return apiError(c, 404, "NOT_FOUND", "Mailbox not found");
    }

    // Mail's user.updated handler announces their addresses, both included.
    deferWebhookTask((eventId) =>
      queueUserWebhookEvent(c.env, "user.updated", ownerUserId, eventId)
    );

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
