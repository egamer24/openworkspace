import { and, eq, ne } from "drizzle-orm";

import type { Database } from "../db/client";
import { samlApplications, samlAuthnRequests } from "../db/schema";
import { accessTeamStatements } from "../sso/access-team-statements";
import { lockedEntityId } from "./entity-id";

type SamlApp = typeof samlApplications.$inferInsert & { id: string };

/**
 * The one way a SAML app is written, from the admin API, the deployment's
 * declarations or a restore: created, or changed (its Entity ID locked
 * once it issued persistent NameIDs, `lockedEntityId`), its access teams
 * rewritten, and sign-ins in progress dropped so they start again under
 * the new terms. Its certificate is the one `samlCertificate` returned.
 * The statements, for one batch.
 */
export function savedSamlAppStatements(
  db: Database,
  app: SamlApp,
  accessTeams: readonly { teamId: string; sentAs: string | null }[]
) {
  const { id, createdByUserId: _owner, createdAt: _created, ...fields } = app;

  return [
    db
      .insert(samlApplications)
      .values(app)
      .onConflictDoUpdate({
        target: samlApplications.id,
        set: { ...fields, entityId: lockedEntityId(db, app.entityId) },
      }),
    ...samlChangeStatements(db, id, accessTeams),
  ] as const;
}

export function samlChangeStatements(
  db: Database,
  id: string,
  accessTeams?: readonly { teamId: string; sentAs: string | null }[]
) {
  return [
    ...(accessTeams
      ? accessTeamStatements(db, { protocol: "saml", id }, accessTeams)
      : []),
    db
      .delete(samlAuthnRequests)
      .where(
        and(
          eq(samlAuthnRequests.applicationId, id),
          ne(samlAuthnRequests.status, "responded")
        )
      ),
  ] as const;
}
