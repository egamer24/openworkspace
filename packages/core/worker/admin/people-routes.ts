/** People: invitations, access links, changing a person (name, role, permissions, status), and deleting one. */
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";

import type { AccessLinkKind } from "../../shared/auth";
import { INVITATION_TTL_MS, RECOVERY_TTL_MS } from "../auth/constants";
import { adminAccessRefusal, administratorRefusal } from "../auth/permissions";
import { personalAccountRecords } from "../auth/personal-account";
import type { PersonalAccountInput } from "../auth/personal-account";
import { endUnusedAccessLinks, revokeUserAccess } from "../auth/revocation";
import { mailDomainAllowed, mailDomainRefusal } from "../config/mail-domains";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { uniqueConflict } from "../db/errors";
import {
  accessLinks,
  mailboxes,
  passkeyCredentials,
  users,
} from "../db/schema";
import type { AppEnv } from "../env";
import type { BatchStatement } from "../lib/batch";
import { randomToken, hashToken } from "../lib/crypto";
import { apiError } from "../lib/http";
import { identityProviderOrigin } from "../lib/identity-provider-origin";
import { createId } from "../lib/ids";
import { describeIssues } from "../lib/issues";
import { zValidator } from "../lib/validator";
import { deferWebhookTask, queueUserWebhookEvent } from "../webhooks/service";
import { changesAccess } from "./access-changes";
import {
  accessibleMailboxIds,
  addressRefusal,
  takenAddress,
  announceAddressChanges,
} from "./mailbox-routes";
import { erasePerson } from "./person-erasure";
import { anotherActiveAdministratorRemains } from "./records";
import { createInvitationSchema, updateUserSchema } from "./schemas";

async function prepareAccessLink(input: {
  kind: AccessLinkKind;
  userId: string;
  createdByUserId: string;
  /** The workspace's configured origin, where the link's passkey works. */
  origin: string;
  now: Date;
}) {
  const token = randomToken();

  const expiresAt = new Date(
    input.now.getTime() +
      (input.kind === "invitation" ? INVITATION_TTL_MS : RECOVERY_TTL_MS)
  );

  return {
    values: {
      id: createId("lnk"),
      kind: input.kind,
      userId: input.userId,
      tokenHash: await hashToken(token),
      createdByUserId: input.createdByUserId,
      expiresAt,
      createdAt: input.now,
    },
    result: {
      kind: input.kind,
      url: new URL(
        `/${input.kind === "invitation" ? "invite" : "recover"}/${token}`,
        input.origin
      ).toString(),
      expiresAt,
      userId: input.userId,
    },
  };
}

/**
 * The one way a person comes to be after the first administrator: an
 * invitation and a restore. Their user row and primary mailbox go in one D1
 * batch with `alongside` (an invitation's link), so a person never exists
 * without a primary address. The name and address are checked as an
 * invitation's, the address on one of the workspace's mail domains. The
 * refusal, or the primary mailbox's id once written and announced.
 */
export async function createPerson(
  env: Env,
  db: Database,
  input: Omit<PersonalAccountInput, "mailboxId" | "now">,
  alongside: readonly BatchStatement[]
) {
  const checked = createInvitationSchema.safeParse({
    name: input.name,
    email: input.email,
  });

  if (!checked.success) {
    return addressRefusal(400, describeIssues(checked.error.issues));
  }

  if (!mailDomainAllowed(checked.data.email)) {
    return addressRefusal(400, mailDomainRefusal());
  }

  const mailboxId = createId("mbx");

  const account = personalAccountRecords({
    ...input,
    ...checked.data,
    mailboxId,
    now: new Date(),
  });

  const taken = await uniqueConflict(
    () =>
      db.batch([
        db.insert(users).values(account.user),
        db.insert(mailboxes).values(account.mailbox),
        ...alongside,
      ]),
    { [takenAddress]: "Email address is already in use" }
  );

  if (taken) return addressRefusal(409, taken);

  await announceAddressChanges(env, { created: [mailboxId] });

  return { mailboxId };
}

export const peopleAdminRoutes = new Hono<AppEnv>()
  .post(
    "/invitations",
    zValidator("json", createInvitationSchema),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);
      const admin = c.get("user");
      const userId = createId("usr");

      const invitation = await prepareAccessLink({
        kind: "invitation",
        userId,
        createdByUserId: admin.id,
        origin: identityProviderOrigin(c.env),
        now: new Date(),
      });

      const created = await createPerson(
        c.env,
        db,
        {
          userId,
          name: input.name,
          email: input.email,
          role: "member",
          status: "invited",
          createdByUserId: admin.id,
        },
        [db.insert(accessLinks).values(invitation.values)]
      );

      if ("refusal" in created) {
        return apiError(
          c,
          created.status,
          created.status === 409 ? "CONFLICT" : "BAD_REQUEST",
          created.refusal
        );
      }

      return c.json({ ok: true as const, accessLink: invitation.result }, 201);
    }
  )
  .post("/users/:id/access-link", async (c) => {
    const db = createDb(c.env.DB);
    const userId = c.req.param("id");

    const [target] = await db
      .select({
        id: users.id,
        role: users.role,
        status: users.status,
        permissions: users.permissions,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    if (!target) return apiError(c, 404, "NOT_FOUND", "User not found");

    if (target.status === "disabled") {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "Enable the account before creating a recovery link"
      );
    }

    const admin = c.get("user");
    const now = new Date();

    const kind: AccessLinkKind =
      target.status === "invited" ? "invitation" : "recovery";

    // A plain member's invitation is what inviting gives (admin.people). A
    // link for someone with powers (a role or permissions a restore or an
    // administrator gave them), or for an account (recovery), signs in with
    // those powers.
    if (
      kind === "recovery" ||
      target.role !== "member" ||
      target.permissions.length > 0
    ) {
      const refusal = adminAccessRefusal(c);

      if (refusal) return refusal;
    }

    const accessLink = await prepareAccessLink({
      kind,
      userId,
      createdByUserId: admin.id,
      origin: identityProviderOrigin(c.env),
      now,
    });

    await db.batch([
      endUnusedAccessLinks(db, userId, { kind }),
      db.insert(accessLinks).values(accessLink.values),
    ] as const);

    return c.json(
      {
        ok: true as const,
        accessLink: accessLink.result,
      },
      201
    );
  })
  .patch(
    "/users/:id",
    changesAccess,
    zValidator("json", updateUserSchema),
    async (c) => {
      const db = createDb(c.env.DB);
      const userId = c.req.param("id");
      const input = c.req.valid("json");

      const [target] = await db
        .select({
          id: users.id,
          name: users.name,
          status: users.status,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!target) return apiError(c, 404, "NOT_FOUND", "User not found");

      if (input.status === "disabled" && userId === c.get("user").id) {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "You cannot disable your own account"
        );
      }

      const changesPowers =
        input.role !== undefined || input.permissions !== undefined;

      const powersRefusal = changesPowers
        ? administratorRefusal(
            c,
            input.role === undefined
              ? "Only administrators can change what people may manage"
              : "Only administrators can change who is an administrator"
          )
        : null;

      if (powersRefusal) return powersRefusal;

      if (input.role === "member" && userId === c.get("user").id) {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "You cannot remove your own administrator role"
        );
      }

      const now = new Date();

      const nameChanged =
        input.name !== undefined && input.name !== target.name;

      // Someone who never joined has no passkey: turning them on gives back
      // their invitation (a revoked one, or one still open), never an active
      // account nobody can sign in to.
      const [passkey] =
        input.status === "active"
          ? await db
              .select({ id: passkeyCredentials.credentialId })
              .from(passkeyCredentials)
              .where(eq(passkeyCredentials.userId, userId))
              .limit(1)
          : [];

      const status =
        input.status === "active" && !passkey ? "invited" : input.status;

      const statusChanged = status !== undefined && status !== target.status;

      // A status change changes who is a member of the mailboxes they open:
      // the Everyone team counts only active people, so its mailboxes are
      // among those before a disabling and after a re-enabling.
      const mailboxesBefore = statusChanged
        ? await accessibleMailboxIds(db, userId)
        : [];

      // Demoting or disabling an administrator needs another active one to
      // remain. The condition is part of the UPDATE, so two such changes
      // running at once cannot both pass it.
      const removesAdministrator =
        input.role === "member" || input.status === "disabled";

      const update = db
        .update(users)
        .set({
          // Drizzle leaves the columns of omitted (undefined) fields unchanged.
          name: input.name,
          role: input.role,
          permissions: input.permissions,
          status,
          updatedAt: now,
        })
        .where(
          and(
            eq(users.id, userId),
            removesAdministrator
              ? anotherActiveAdministratorRemains(db, userId)
              : undefined
          )
        )
        .returning({ id: users.id });

      // An access link, invitation or recovery, was allowed for the powers
      // the person had when it was made (POST /users/:id/access-link); with
      // new ones it must not sign them in, so a new link is asked for under
      // the new powers' rule.
      const [[updated]] = changesPowers
        ? await db.batch([update, endUnusedAccessLinks(db, userId)] as const)
        : [await update];

      if (!updated) {
        return apiError(
          c,
          409,
          "CONFLICT",
          "The workspace needs another active administrator first"
        );
      }

      const personalMailboxUpdate =
        input.name !== undefined && nameChanged
          ? db
              .update(mailboxes)
              .set({
                displayName: input.name,
                updatedAt: now,
              })
              .where(
                and(
                  eq(mailboxes.ownerUserId, userId),
                  eq(mailboxes.isPrimary, true)
                )
              )
          : null;

      const disabled = status === "disabled" && target.status !== "disabled";

      if (disabled) {
        await revokeUserAccess(c.env, db, userId, {
          alongside: personalMailboxUpdate ? [personalMailboxUpdate] : [],
        });
      } else if (personalMailboxUpdate) {
        await personalMailboxUpdate;
      }

      deferWebhookTask((eventId) =>
        queueUserWebhookEvent(c.env, "user.updated", userId, eventId)
      );

      // A new name is their own mailboxes' names.
      const [personalMailbox] = nameChanged
        ? await db
            .select({ id: mailboxes.id })
            .from(mailboxes)
            .where(
              and(
                eq(mailboxes.ownerUserId, userId),
                eq(mailboxes.isPrimary, true)
              )
            )
            .limit(1)
        : [];

      await announceAddressChanges(c.env, {
        updated: [
          ...mailboxesBefore,
          ...(statusChanged ? await accessibleMailboxIds(db, userId) : []),
          ...(personalMailbox ? [personalMailbox.id] : []),
        ],
        accessChanged: disabled,
      });

      return c.json({ ok: true as const });
    }
  )
  // Deleting is a second step after disabling: only a disabled person goes,
  // with what they kept (person-erasure.ts).
  .delete("/users/:id", changesAccess, async (c) => {
    const userId = c.req.param("id");

    if (userId === c.get("user").id) {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        "You cannot delete your own account"
      );
    }

    const result = await erasePerson(
      c.env,
      createDb(c.env.DB),
      userId,
      c.get("user").id
    );

    if (result === "not disabled") {
      return apiError(
        c,
        409,
        "CONFLICT",
        "Disable the account before deleting the person"
      );
    }

    if (result === "module failed") {
      return apiError(
        c,
        502,
        "BAD_GATEWAY",
        "Some of the person's data could not be deleted; try again"
      );
    }

    if (result === "changed") {
      return apiError(
        c,
        409,
        "CONFLICT",
        "The person's addresses changed; try deleting them again"
      );
    }

    return c.json({ ok: true as const, userId });
  });
