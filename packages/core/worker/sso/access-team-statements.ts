import { eq } from "drizzle-orm";

import type { Database } from "../db/client";
import {
  oidcClientAccessTeams,
  samlApplicationAccessTeams,
} from "../db/schema";
import { insertRowSlices } from "../lib/batch";
import type { BatchStatement } from "../lib/batch";

type AccessTeam = { teamId: string; sentAs: string | null };

/**
 * The one way an app's access teams are written, by the admin API, the
 * deployment's declarations and a restore: the ones it had are replaced by
 * `accessTeams`, inserted as many at a time as a statement takes. The
 * statements, for the batch that writes the app.
 */
export function accessTeamStatements(
  db: Database,
  app: { protocol: "oidc" | "saml"; id: string },
  accessTeams: readonly AccessTeam[]
) {
  if (app.protocol === "oidc") {
    const statements: BatchStatement[] = [
      db
        .delete(oidcClientAccessTeams)
        .where(eq(oidcClientAccessTeams.clientId, app.id)),
      ...insertRowSlices(oidcClientAccessTeams, accessTeams).map((slice) =>
        db
          .insert(oidcClientAccessTeams)
          .values(slice.map((team) => ({ clientId: app.id, ...team })))
      ),
    ];

    return statements;
  }

  const statements: BatchStatement[] = [
    db
      .delete(samlApplicationAccessTeams)
      .where(eq(samlApplicationAccessTeams.applicationId, app.id)),
    ...insertRowSlices(samlApplicationAccessTeams, accessTeams).map((slice) =>
      db
        .insert(samlApplicationAccessTeams)
        .values(slice.map((team) => ({ applicationId: app.id, ...team })))
    ),
  ];

  return statements;
}
