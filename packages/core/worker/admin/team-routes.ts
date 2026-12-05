import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";

import { sameTeamPermissions } from "../../shared/workspace";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { uniqueConflict, violatesForeignKey } from "../db/errors";
import { teamMembers, teams, users } from "../db/schema";
import type { AppEnv } from "../env";
import { inJsonList, insertRowSlices, nonEmptyBatch } from "../lib/batch";
import type { BatchStatement } from "../lib/batch";
import { apiError } from "../lib/http";
import { createId } from "../lib/ids";
import { zValidator } from "../lib/validator";
import { allTeamPermissionIds, runModuleHooks } from "../modules";
import { insertOidcAudit } from "../oidc/service";
import {
  changesAccess,
  changesTeams,
  followAccessChange,
} from "./access-changes";
import { hasKnownUserIds } from "./records";
import {
  personTeamsChangeSchema,
  teamInputSchema,
  teamUpdateSchema,
} from "./schemas";
import { userTargetRefusal } from "./target-guard";
import type { UserTargetRefusal } from "./target-guard";

/**
 * Changing who is on a team acts on each person added, removed or whose
 * send rights change, as for any change to that person (target-guard.ts);
 * a team for everyone covers administrators, so only they may make one or
 * end it. The refusal, or null.
 */
export function membershipRefusal(
  c: Context<AppEnv>,
  db: Database,
  userIds: Iterable<string>,
  coversEveryone: boolean
) {
  if (coversEveryone && c.get("user").role !== "admin") {
    return Promise.resolve({
      status: 403,
      code: "FORBIDDEN",
      message: "Only administrators can change a team for everyone",
    } satisfies UserTargetRefusal);
  }

  return userTargetRefusal(c, db, [...new Set(userIds)]);
}

function refused(c: Context<AppEnv>, refusal: MembershipRefusal) {
  return apiError(c, refusal.status, refusal.code, refusal.message);
}

/** The teams `userId` is on, or would be while active: theirs, and every team for everyone. */
export async function teamsOf(db: Database, userId: string) {
  const rows = await db
    .select({ id: teams.id })
    .from(teams)
    .leftJoin(
      teamMembers,
      and(eq(teamMembers.teamId, teams.id), eq(teamMembers.userId, userId))
    )
    .where(or(eq(teams.everyone, true), isNotNull(teamMembers.userId)));

  return rows.map((row) => row.id);
}

/**
 * After a change of who is on `teamIds` (or what they may do there) is
 * stored, the modules follow (`teamsChanged`); a failure is logged. Single
 * sign-on apps follow after every change here (`changesTeams`,
 * `changesAccess` on the routes).
 */
export async function teamsChanged(env: Env, teamIds: readonly string[]) {
  if (!teamIds.length) return;

  try {
    await runModuleHooks("teamsChanged", env, teamIds);
  } catch (error) {
    console.error("A module could not follow a change of teams", error);
  }
}

/** Who is on a team now; an everyone team keeps no rows. */
async function currentMembers(db: Database, teamId: string) {
  const rows = await db
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(eq(teamMembers.teamId, teamId));

  return rows.map((row) => row.userId);
}

/**
 * A change of who is on teams: people added to one (or whose team
 * permissions on it change), and people taken off one.
 */
export type MembershipChange = {
  added: readonly { teamId: string; userId: string; permissions: string[] }[];
  removed: readonly { teamId: string; userId: string }[];
};

/** Why a change of who is on teams was not written: a person refused, or a handle in use. */
export type MembershipRefusal =
  | UserTargetRefusal
  | { status: 409; code: "CONFLICT"; message: string };

/** What a team's own row, written alongside, may find taken. */
const takenHandle = {
  "teams.id": "Team ID is already in use",
  "teams.slug": "Team handle is already in use",
};

/**
 * The one way who is on a team is written: a team's page, a person's page
 * and a restore. Only the people the change names are touched, so someone
 * else's change meanwhile stays. Each person it actually changes must be
 * one `c` may manage (`membershipRefusal`, with `everyoneTeamId` for a
 * team for everyone made or ended); `alongside` (the team's own row, the
 * audit) goes in the same batch. Then the teams' addresses are announced
 * and mailbox access follows. The refusal (409 when a handle the change
 * writes is in use), or null once written.
 */
export async function changeMembership(
  c: Context<AppEnv>,
  db: Database,
  change: MembershipChange,
  options: { everyoneTeamId?: string; alongside: readonly BatchStatement[] }
) {
  const teamIds = [
    ...new Set(
      [...change.added, ...change.removed].map((member) => member.teamId)
    ),
  ];

  const current = await db
    .select({
      teamId: teamMembers.teamId,
      userId: teamMembers.userId,
      permissions: teamMembers.permissions,
    })
    .from(teamMembers)
    .where(inJsonList(teamMembers.teamId, teamIds));

  const permissionsNow = new Map(
    current.map((row) => [`${row.teamId}\0${row.userId}`, row.permissions])
  );

  const key = (member: { teamId: string; userId: string }) =>
    `${member.teamId}\0${member.userId}`;

  const added = change.added.filter((member) => {
    const now = permissionsNow.get(key(member));

    return !now || !sameTeamPermissions(now, member.permissions);
  });

  const removed = change.removed.filter((member) =>
    permissionsNow.has(key(member))
  );

  const refusal = await membershipRefusal(
    c,
    db,
    [...added, ...removed].map((member) => member.userId),
    Boolean(options.everyoneTeamId)
  );

  if (refusal) return refusal;

  const now = new Date();
  const removedByTeam = new Map<string, string[]>();

  for (const { teamId, userId } of removed) {
    const userIds = removedByTeam.get(teamId) ?? [];
    userIds.push(userId);
    removedByTeam.set(teamId, userIds);
  }

  const batch = nonEmptyBatch([
    ...options.alongside,
    // One statement per team: a team of hundreds turned into a team for
    // everyone stays one statement.
    ...[...removedByTeam].map(([teamId, members]) =>
      db
        .delete(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, teamId),
            inJsonList(teamMembers.userId, members)
          )
        )
    ),
    ...insertRowSlices(teamMembers, added).map((slice) =>
      db
        .insert(teamMembers)
        .values(slice.map((member) => ({ ...member, createdAt: now })))
        .onConflictDoUpdate({
          target: [teamMembers.teamId, teamMembers.userId],
          set: { permissions: sql`excluded.permissions` },
        })
    ),
  ]);

  if (batch) {
    const taken = await uniqueConflict(() => db.batch(batch), takenHandle);

    if (taken) {
      return {
        status: 409,
        code: "CONFLICT",
        message: taken,
      } satisfies MembershipRefusal;
    }
  }

  // Switching Everyone changes the team even when there are no explicit members.
  if (options.everyoneTeamId && !teamIds.includes(options.everyoneTeamId)) {
    teamIds.push(options.everyoneTeamId);
  }

  await teamsChanged(c.env, teamIds);

  return null;
}

/**
 * Creates a team as the admin API does, with `id` (a restore keeps the
 * team's own), its members written by `changeMembership`. The refusal (409
 * for a handle already in use), or null.
 */
export function createTeam(
  c: Context<AppEnv>,
  db: Database,
  id: string,
  input: z.output<typeof teamInputSchema>
) {
  const now = new Date();

  return changeMembership(
    c,
    db,
    {
      // An "everyone" team keeps no member rows: its membership is the workspace.
      added: (input.everyone ? [] : input.members).map((member) => ({
        teamId: id,
        ...member,
      })),
      removed: [],
    },
    {
      everyoneTeamId: input.everyone ? id : undefined,
      alongside: [
        db.insert(teams).values({
          id,
          name: input.name,
          slug: input.slug,
          description: input.description,
          everyone: input.everyone,
          createdByUserId: c.get("user").id,
          createdAt: now,
          updatedAt: now,
        }),
        insertOidcAudit(db, {
          eventType: "team.created",
          actorUserId: c.get("user").id,
          detail: { teamId: id },
        }),
      ],
    }
  );
}

const DECLARED_TEAM_MESSAGE =
  "This team is declared in alchemy.run.ts; change or remove it there and deploy";

export const teamAdminRoutes = new Hono<AppEnv>()
  .post(
    "/teams",
    changesTeams,
    zValidator(
      "json",
      teamInputSchema.extend({
        importId: z
          .string()
          .regex(/^team_import_[0-9a-f]{64}$/u)
          .optional(),
      })
    ),
    async (c) => {
      const input = c.req.valid("json");
      const db = createDb(c.env.DB);

      if (
        !(await hasKnownUserIds(
          db,
          input.members.map((member) => member.userId)
        ))
      ) {
        return apiError(c, 400, "BAD_REQUEST", "Unknown team member");
      }

      const id = input.importId ?? createId("team");
      const refusal = await createTeam(c, db, id, input);

      if (refusal) return refused(c, refusal);

      return c.json({ ok: true as const, teamId: id }, 201);
    }
  )
  .patch("/teams/:id", zValidator("json", teamUpdateSchema), async (c) => {
    const input = c.req.valid("json");
    const teamId = c.req.param("id");
    const db = createDb(c.env.DB);

    if (
      !(await hasKnownUserIds(
        db,
        (input.members?.added ?? []).map((member) => member.userId)
      ))
    ) {
      return apiError(c, 400, "BAD_REQUEST", "Unknown team member");
    }

    const [team] = await db
      .select({
        slug: teams.slug,
        everyone: teams.everyone,
        name: teams.name,
        description: teams.description,
        managedBy: teams.managedBy,
      })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1);

    if (!team) return apiError(c, 404, "NOT_FOUND", "Team not found");

    // A declared team's name, handle and description are alchemy.run.ts's;
    // its people are this workspace's. A field sent unchanged is no change.
    if (
      team.managedBy &&
      ((input.name !== undefined && input.name !== team.name) ||
        (input.slug !== undefined && input.slug !== team.slug) ||
        (input.description !== undefined &&
          input.description !== team.description) ||
        (input.everyone !== undefined && input.everyone !== team.everyone))
    ) {
      return apiError(c, 409, "CONFLICT", DECLARED_TEAM_MESSAGE);
    }

    const everyone = input.everyone ?? team.everyone;

    // A team for everyone keeps no member rows: becoming one takes
    // everyone listed off it.
    const change: MembershipChange = everyone
      ? {
          added: [],
          removed: (await currentMembers(db, teamId)).map((userId) => ({
            teamId,
            userId,
          })),
        }
      : {
          added: (input.members?.added ?? []).map((member) => ({
            teamId,
            ...member,
          })),
          removed: (input.members?.removed ?? []).map((userId) => ({
            teamId,
            userId,
          })),
        };

    const refusal = await changeMembership(c, db, change, {
      everyoneTeamId: everyone === team.everyone ? undefined : teamId,
      alongside: [
        db
          .update(teams)
          .set({
            // Drizzle leaves the columns of omitted (undefined) fields unchanged.
            name: input.name,
            slug: input.slug,
            description: input.description,
            everyone: input.everyone,
            updatedAt: new Date(),
          })
          .where(eq(teams.id, teamId)),
        insertOidcAudit(db, {
          eventType: "team.updated",
          actorUserId: c.get("user").id,
          detail: { teamId },
        }),
      ],
    });

    if (refusal) return refused(c, refusal);

    const rebindTeams =
      everyone !== team.everyone ||
      (input.slug !== undefined && input.slug !== team.slug);

    // SCIM also publishes the team's display name. Descriptions are local.
    if (
      rebindTeams ||
      input.members ||
      (input.name !== undefined && input.name !== team.name)
    ) {
      await followAccessChange(c, rebindTeams);
    }

    return c.json({ ok: true as const });
  })
  /**
   * Puts one person on teams and takes them off others; their other teams
   * stay as they are. Everyone needs no membership.
   */
  .patch(
    "/teams/person/:userId",
    changesAccess,
    zValidator("json", personTeamsChangeSchema),
    async (c) => {
      const { add, remove } = c.req.valid("json");
      const userId = c.req.param("userId");
      const db = createDb(c.env.DB);

      const [person] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      if (!person) return apiError(c, 404, "NOT_FOUND", "User not found");

      const wanted = await db
        .select({ id: teams.id, everyone: teams.everyone })
        .from(teams)
        .where(inJsonList(teams.id, add));

      if (wanted.length !== add.length) {
        return apiError(c, 400, "BAD_REQUEST", "Unknown team");
      }

      if (wanted.some((team) => team.everyone)) {
        return apiError(
          c,
          400,
          "BAD_REQUEST",
          "Everyone already includes every active person"
        );
      }

      const current = new Set(
        (
          await db
            .select({ teamId: teamMembers.teamId })
            .from(teamMembers)
            .where(eq(teamMembers.userId, userId))
        ).map((row) => row.teamId)
      );

      // A team they are on keeps their send rights; one they already left
      // (or that was deleted) needs nothing.
      const added = add.filter((id) => !current.has(id));
      const removed = remove.filter((id) => current.has(id));

      if (!added.length && !removed.length) {
        return c.json({ ok: true as const });
      }

      const refusal = await changeMembership(
        c,
        db,
        {
          added: added.map((teamId) => ({
            teamId,
            userId,
            permissions: allTeamPermissionIds(),
          })),
          removed: removed.map((teamId) => ({ teamId, userId })),
        },
        {
          alongside: [...added, ...removed].map((teamId) =>
            insertOidcAudit(db, {
              eventType: "team.updated",
              actorUserId: c.get("user").id,
              detail: { teamId },
            })
          ),
        }
      );

      if (refusal) return refused(c, refusal);

      return c.json({ ok: true as const });
    }
  )
  .delete("/teams/:id", changesTeams, async (c) => {
    const db = createDb(c.env.DB);
    const teamId = c.req.param("id");

    const [team] = await db
      .select({
        id: teams.id,
        everyone: teams.everyone,
        managedBy: teams.managedBy,
      })
      .from(teams)
      .where(eq(teams.id, teamId))
      .limit(1);

    if (!team) return apiError(c, 404, "NOT_FOUND", "Team not found");

    if (team.managedBy) {
      return apiError(c, 409, "CONFLICT", DECLARED_TEAM_MESSAGE);
    }

    const refusal = await membershipRefusal(
      c,
      db,
      await currentMembers(db, teamId),
      team.everyone
    );

    if (refusal) return refused(c, refusal);

    try {
      await db.batch([
        db.delete(teams).where(eq(teams.id, teamId)),
        insertOidcAudit(db, {
          eventType: "team.deleted",
          actorUserId: c.get("user").id,
          detail: { teamId },
        }),
      ]);
    } catch (error) {
      // A module's rows that belong to the team (its addresses) hold it.
      if (violatesForeignKey(error)) {
        return apiError(
          c,
          409,
          "CONFLICT",
          "Move what belongs to the team, such as its addresses, to another team or delete it first"
        );
      }

      throw error;
    }

    return c.json({ ok: true as const });
  });
