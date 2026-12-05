import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";

import { declaredTeamsSchema } from "../../shared/team-declarations";
import { teamsChanged } from "../admin/team-routes";
import { createDb } from "../db/client";
import { teams, users } from "../db/schema";
import { declaredApplier } from "../lib/declared-sync";
import type { DeclaredOutcome } from "../lib/declared-sync";
import { createId } from "../lib/ids";
import { insertOidcAudit } from "../oidc/service";

/**
 * Writes the teams declared in alchemy.run.ts (DECLARED_TEAMS) to D1: a
 * team with the handle is created, or taken over when it exists; one taken
 * out of the code stays, no longer declared. Who is on them is managed in
 * the workspace.
 */
const declaredTeams = declaredApplier({
  source: (env) => env.DECLARED_TEAMS ?? "[]",
  apply: applyDeclarations,
});

/** Applies the declared teams: on deploy, before the apps that may name them. */
export const applyDeclaredTeams = declaredTeams.apply;

async function applyDeclarations(env: Env, source: string) {
  const db = createDb(env.DB);
  const declared = declaredTeamsSchema.parse(JSON.parse(source));

  // A team needs a creator; until the first administrator exists there is none.
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.status, "active")))
    .orderBy(asc(users.createdAt))
    .limit(1);

  if (!owner) {
    return { status: "waiting", problems: [] } satisfies DeclaredOutcome;
  }

  const slugs = declared.map((team) => team.slug);

  const current = await db
    .select({
      id: teams.id,
      slug: teams.slug,
      name: teams.name,
      description: teams.description,
      everyone: teams.everyone,
      managedBy: teams.managedBy,
    })
    .from(teams)
    .where(
      or(
        isNotNull(teams.managedBy),
        ...(slugs.length ? [inArray(teams.slug, slugs)] : [])
      )
    );

  const problems: string[] = [];
  const created: string[] = [];
  const now = new Date();
  const statements = [];

  for (const team of declared) {
    const row = current.find((existing) => existing.slug === team.slug);

    if (row?.everyone) {
      problems.push(
        `${team.slug}: the team for everyone can't be declared; name it in an app's access as "everyone"`
      );
      continue;
    }

    if (!row) {
      const id = createId("team");
      created.push(id);
      statements.push(
        db.insert(teams).values({
          id,
          name: team.name,
          slug: team.slug,
          description: team.description,
          everyone: false,
          managedBy: "deployment",
          createdByUserId: owner.id,
          createdAt: now,
          updatedAt: now,
        }),
        insertOidcAudit(db, {
          eventType: "team.created",
          actorUserId: owner.id,
          detail: { teamId: id },
        })
      );
      continue;
    }

    if (
      row.managedBy &&
      row.name === team.name &&
      row.description === team.description
    ) {
      continue;
    }

    statements.push(
      db
        .update(teams)
        .set({
          name: team.name,
          description: team.description,
          managedBy: "deployment",
          updatedAt: now,
        })
        .where(eq(teams.id, row.id))
    );
  }

  // Taken out of the code: the team and its people stay, managed here now.
  const released = current
    .filter((row) => row.managedBy && !slugs.includes(row.slug))
    .map((row) => row.id);

  if (released.length) {
    statements.push(
      db
        .update(teams)
        .set({ managedBy: null, updatedAt: now })
        .where(inArray(teams.id, released))
    );
  }

  const [first, ...rest] = statements;

  if (first) await db.batch([first, ...rest]);

  // A new team has no one on it yet, but modules hear it exists.
  if (created.length) await teamsChanged(env, created);

  return {
    status: problems.length ? "partial" : "applied",
    problems,
  } satisfies DeclaredOutcome;
}
