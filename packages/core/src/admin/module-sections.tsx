import { Suspense } from "react";

import { clientModules } from "../modules";
import { AdminPanelBody } from "./admin-panel";
import type { AdminTeam, AdminUser } from "./types";

/** The modules' sections in a person's card (`ClientModule.person`). */
export function PersonSections({ user }: { user: AdminUser }) {
  const sections = clientModules().flatMap((module) => module.person ?? []);

  if (!sections.length) return null;

  return (
    <AdminPanelBody className="space-y-5 pt-0">
      {sections.map(({ id, Component }) => (
        <Suspense key={id} fallback={null}>
          <Component user={user} />
        </Suspense>
      ))}
    </AdminPanelBody>
  );
}

/** The modules' sections in a saved team's card (`ClientModule.team`). */
export function TeamSections({ team }: { team: AdminTeam }) {
  return clientModules().flatMap((module) =>
    (module.team ?? []).map(({ id, Component }) => (
      <Suspense key={id} fallback={null}>
        <Component team={team} />
      </Suspense>
    ))
  );
}

/** What "Delete person" says goes with them: core's part, then each module's. */
export function personErasureCopy() {
  return [
    "Their passkeys and app sign-ins are deleted.",
    ...clientModules().flatMap((module) =>
      module.personErasure ? [module.personErasure] : []
    ),
    "What's deleted can't be restored. Teams, team addresses and apps they set up stay.",
  ].join(" ");
}
