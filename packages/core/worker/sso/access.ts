import { waitUntil } from "cloudflare:workers";

import { createDb } from "../db/client";
import {
  endOidcSessions,
  sendBackchannelLogouts,
} from "../oidc/backchannel-logout";
import { requestScimSync } from "../scim/sync";

/*
 * Access to SSO apps follows team membership. Whenever who is in a team or
 * which teams an app admits changes, people who fell out lose their OIDC
 * consents and tokens, and apps that listen are told (back-channel logout).
 * Sign-in, token refresh and userinfo check access again anyway; this makes
 * the loss immediate and visible to the app.
 */

/**
 * What an app receives in groups for the access teams a person is in: the
 * values set for those teams. A team without a value is not sent.
 */
export function groupValues(teams: { sentAs: string | null }[]) {
  return [
    ...new Set(teams.flatMap((team) => (team.sentAs ? [team.sentAs] : []))),
  ].sort();
}

/**
 * What follows anything that may change who may use which app (people,
 * teams, an app's access teams, a restore, the declarations): people no
 * longer admitted lose their OIDC sessions now, and provisioned apps sync
 * after the response (`waitUntil`), which needn't wait for the queue.
 */
export async function accessChanged(env: Env) {
  await revokeLostOidcAccess(env);

  waitUntil(
    requestScimSync(env).catch((error) =>
      console.error("Could not request SCIM sync", error)
    )
  );
}

/** Ends OIDC sessions held by people no longer in a team their app admits. */
async function revokeLostOidcAccess(env: Env) {
  const db = createDb(env.DB);

  const { statements, logouts } = await endOidcSessions(db, {
    lostAccess: true,
  });

  await db.batch(statements);
  await sendBackchannelLogouts(env, logouts);
}
