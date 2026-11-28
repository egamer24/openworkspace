import { waitUntil } from "cloudflare:workers";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

import type { AccessLinkKind } from "../../shared/auth";
import { required } from "../../shared/invariant";
import type { Database } from "../db/client";
import { accessLinks, authChallenges, samlAuthnRequests } from "../db/schema";
import { nonEmptyBatch } from "../lib/batch";
import { moduleHookStatements } from "../modules";
import {
  sendBackchannelLogouts,
  endOidcSessions,
} from "../oidc/backchannel-logout";
import { endSessions } from "./session-records";

/**
 * Ends the person's unused access links: all of them, or only those of
 * `kind`. `keepId` spares the link being redeemed in the same batch.
 */
export function endUnusedAccessLinks(
  db: Database,
  userId: string,
  options: { kind?: AccessLinkKind; keepId?: string } = {}
) {
  return db
    .delete(accessLinks)
    .where(
      and(
        eq(accessLinks.userId, userId),
        isNull(accessLinks.consumedAt),
        options.kind ? eq(accessLinks.kind, options.kind) : undefined,
        options.keepId ? ne(accessLinks.id, options.keepId) : undefined
      )
    );
}

/**
 * Everything that lets a person in, short of their passkeys and their OIDC
 * sessions (`endOidcSessions`): browser sessions, pending sign-in
 * challenges and access links, and SAML sign-ins in progress.
 * `keepAccessLinkId` spares the link being redeemed in the same batch.
 */
function userAccessRevocations(
  db: Database,
  userId: string,
  keepAccessLinkId?: string
) {
  return [
    ...endSessions(db, userId),
    db.delete(authChallenges).where(eq(authChallenges.userId, userId)),
    endUnusedAccessLinks(db, userId, { keepId: keepAccessLinkId }),
    db.delete(samlAuthnRequests).where(eq(samlAuthnRequests.userId, userId)),
  ] as const;
}

/**
 * Signs a person out of everything: when they are disabled, and when they
 * recover their account (whoever had their passkey or a session must not
 * keep a way in). `alongside` runs first in the same D1 batch, so the
 * change and the revocation land together, and with them the modules drop
 * what they keep per device. Afterwards apps with back-channel logout are
 * told.
 */
export async function revokeUserAccess(
  env: Env,
  db: Database,
  userId: string,
  options: {
    alongside?: BatchItem<"sqlite">[];
    keepAccessLinkId?: string;
  } = {}
) {
  const { statements: oidc, logouts: loggedOut } = await endOidcSessions(db, {
    userId,
  });

  const statements = required(
    nonEmptyBatch([
      ...(options.alongside ?? []),
      ...userAccessRevocations(db, userId, options.keepAccessLinkId),
      ...oidc,
      ...moduleHookStatements("sessionsRevoked", db, userId),
    ]),
    "The revocations are never empty"
  );

  await db.batch(statements);

  waitUntil(sendBackchannelLogouts(env, loggedOut));
}
