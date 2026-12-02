import { waitUntil } from "cloudflare:workers";
import { and, eq, isNotNull, notExists, sql } from "drizzle-orm";
import { z } from "zod";

import type { Database } from "../db/client";
import {
  oidcAccessTokens,
  oidcAuthorizationCodes,
  oidcAuthorizationRequests,
  oidcClientAccess,
  oidcClients,
  oidcGrants,
  oidcRefreshTokens,
} from "../db/schema";
import { pokeEventAccess } from "../events/hub";
import { sendInBatches } from "../lib/queue";
import { accessTeamStatements } from "../sso/access-team-statements";
import { signLogoutToken } from "./keys";
import { insertOidcAudit } from "./service";

const LOGOUT_REQUEST_TIMEOUT_MS = 10_000;

/** A queued back-channel logout: who, at which app, and where it listened when their session ended. */
export const backchannelLogoutJobSchema = z.object({
  type: z.literal("backchannel-logout"),
  clientId: z.string().min(1),
  userId: z.string().min(1),
  uri: z.url(),
});

type BackchannelLogoutJob = z.infer<typeof backchannelLogoutJobSchema>;

export class BackchannelLogoutError extends Error {
  constructor(
    message: string,
    /** Whether sending the same logout again may succeed. */
    readonly retryable: boolean
  ) {
    super(message);
    this.name = "BackchannelLogoutError";
  }
}

/**
 * The one way the logouts of ended sessions (`endOidcSessions`) are sent,
 * once the batch that ended them ran. A request hands it to `waitUntil`,
 * so the response needn't wait. A failure is logged: the sessions ended
 * either way. Open MCP event streams check their access at once, since an
 * ended grant, or the change that ended it, may take events away.
 */
export async function sendBackchannelLogouts(
  env: Env,
  logouts: BackchannelLogout[]
) {
  // Not awaited: some callers wait for this, and the hub needn't hold them up.
  waitUntil(pokeEventAccess(env));

  if (!logouts.length) return;

  await queueBackchannelLogouts(env, logouts).catch((error) =>
    console.error("Could not queue back-channel logout", error)
  );
}

async function queueBackchannelLogouts(
  env: Env,
  sessions: BackchannelLogout[]
) {
  await sendInBatches(
    env.IDENTITY_SYNC,
    sessions.map(
      (session) =>
        ({
          type: "backchannel-logout",
          ...session,
        }) satisfies BackchannelLogoutJob
    )
  );
}

/** Sends one logout token to where the app listened. */
export async function deliverBackchannelLogout(
  env: Env,
  job: BackchannelLogout,
  fetcher: typeof fetch = fetch
) {
  const logoutToken = await signLogoutToken(env, {
    clientId: job.clientId,
    userId: job.userId,
  });

  let response: Response;

  try {
    response = await fetcher(job.uri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ logout_token: logoutToken }),
      redirect: "manual",
      signal: AbortSignal.timeout(LOGOUT_REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new BackchannelLogoutError(
      `Back-channel logout request failed: ${error instanceof Error ? error.message : String(error)}`,
      true
    );
  }

  await response.body?.cancel();

  if (response.ok) return;
  throw new BackchannelLogoutError(
    `Back-channel logout returned HTTP ${response.status}`,
    response.status === 429 || response.status >= 500
  );
}

/** Which sessions end: one app's, one person's, or one person's at one app; with `lostAccess`, only those of people its access teams no longer admit. */
export type EndingSessions = {
  clientId?: string;
  userId?: string;
  lostAccess?: boolean;
  /**
   * Where one app's logouts go when its address changes in the same edit:
   * the one it had (null, none), not what is stored once this runs.
   */
  uriBefore?: string | null;
};

/** A back-channel logout to send, with the app's address read before anything changed. */
export type BackchannelLogout = {
  clientId: string;
  userId: string;
  uri: string;
};

const sessionTables = [
  oidcGrants,
  oidcAccessTokens,
  oidcRefreshTokens,
  oidcAuthorizationCodes,
  oidcAuthorizationRequests,
] as const;

function endingWhere(
  db: Database,
  table: (typeof sessionTables)[number],
  ending: EndingSessions
) {
  return and(
    ending.clientId ? eq(table.clientId, ending.clientId) : undefined,
    ending.userId ? eq(table.userId, ending.userId) : undefined,
    // A sign-in still at the login page names nobody yet: it isn't lost.
    ending.lostAccess ? isNotNull(table.userId) : undefined,
    ending.lostAccess
      ? notExists(
          db
            .select({ one: sql`1` })
            .from(oidcClientAccess)
            .where(
              and(
                eq(oidcClientAccess.clientId, table.clientId),
                eq(oidcClientAccess.userId, table.userId)
              )
            )
        )
      : undefined
  );
}

/**
 * The one way OIDC sessions end: the statements that take everything that
 * lets an app act for the people concerned (consents, tokens, codes and
 * sign-ins in progress), and the back-channel logouts to send once they
 * ran. Read before the change that ends them, so each logout goes to the
 * address the app had (it may change or go with the same batch).
 */
export async function endOidcSessions(db: Database, ending: EndingSessions) {
  // A consent or a token is a session the app knows of; codes and
  // sign-ins in progress are not yet.
  const rows = await Promise.all(
    [oidcGrants, oidcAccessTokens, oidcRefreshTokens].map((table) =>
      db
        .selectDistinct({
          clientId: table.clientId,
          userId: table.userId,
          uri: oidcClients.backchannelLogoutUri,
        })
        .from(table)
        .innerJoin(oidcClients, eq(oidcClients.id, table.clientId))
        .where(
          and(
            endingWhere(db, table, ending),
            ending.uriBefore === undefined
              ? isNotNull(oidcClients.backchannelLogoutUri)
              : undefined
          )
        )
    )
  );

  const end = (table: (typeof sessionTables)[number]) =>
    db.delete(table).where(endingWhere(db, table, ending));

  const logouts = new Map<string, BackchannelLogout>();

  for (const row of rows.flat()) {
    const uri = ending.uriBefore === undefined ? row.uri : ending.uriBefore;

    if (uri && row.userId) {
      logouts.set(`${row.clientId}:${row.userId}`, {
        clientId: row.clientId,
        userId: row.userId,
        uri,
      });
    }
  }

  return {
    statements: [
      end(oidcGrants),
      end(oidcAccessTokens),
      end(oidcRefreshTokens),
      end(oidcAuthorizationCodes),
      end(oidcAuthorizationRequests),
    ] as const,
    logouts: [...logouts.values()],
  };
}

/**
 * Whether a change to an app ends every session at it: it was turned off,
 * or it no longer asks for a scope people consented to.
 */
export function changeEndsSessions(
  before: { enabled: boolean; allowedScopes: readonly string[] },
  after: { enabled: boolean; allowedScopes: readonly string[] }
) {
  const kept = new Set(after.allowedScopes);

  return (
    (before.enabled && !after.enabled) ||
    before.allowedScopes.some((scope) => !kept.has(scope))
  );
}

/**
 * What a change to an app does to its sessions, the same for the admin
 * edit and the declarations: one that ends them all (`changeEndsSessions`)
 * ends every session with the change (`statements`, for its batch); else,
 * once it ran (`after`), those of people its access teams no longer
 * admit end. Either way the logouts go where the app listened before it.
 */
export async function clientChangeSessions(
  db: Database,
  client: {
    id: string;
    enabled: boolean;
    allowedScopes: readonly string[];
    backchannelLogoutUri: string | null;
  },
  change: { enabled: boolean; allowedScopes: readonly string[] }
) {
  const ending = changeEndsSessions(client, change)
    ? await endOidcSessions(db, { clientId: client.id })
    : null;

  return {
    statements: ending?.statements ?? [],
    /** Once the change ran: ends lost access, and the logouts to send. */
    async after() {
      if (ending) return ending.logouts;

      const lost = await endOidcSessions(db, {
        clientId: client.id,
        lostAccess: true,
        uriBefore: client.backchannelLogoutUri,
      });

      await db.batch(lost.statements);

      return lost.logouts;
    },
  };
}

/**
 * Cuts one person's connection to an app, from their own settings or an
 * administrator's page: their consent, tokens and sign-ins in progress
 * end (`endOidcSessions`), recorded as `grant.revoked` by `actorUserId`,
 * and the app hears it where it listens. They can connect it again.
 */
export async function disconnectFromClient(
  env: Env,
  db: Database,
  connection: { clientId: string; userId: string; actorUserId: string }
) {
  const { statements, logouts } = await endOidcSessions(db, {
    clientId: connection.clientId,
    userId: connection.userId,
  });

  await db.batch([
    ...statements,
    insertOidcAudit(db, {
      eventType: "grant.revoked",
      actorUserId: connection.actorUserId,
      subjectUserId: connection.userId,
      clientId: connection.clientId,
    }),
  ]);
  waitUntil(sendBackchannelLogouts(env, logouts));
}

/**
 * Turns an app on or off for everyone, as any change to an app does
 * (`clientChangeSessions`): turned off, its sessions end with it and it
 * may not sign anyone in.
 */
export async function setClientEnabled(
  env: Env,
  db: Database,
  client: {
    id: string;
    enabled: boolean;
    allowedScopes: readonly string[];
    backchannelLogoutUri: string | null;
  },
  enabled: boolean,
  actorUserId: string
) {
  const sessions = await clientChangeSessions(db, client, {
    enabled,
    allowedScopes: client.allowedScopes,
  });

  await db.batch([
    db
      .update(oidcClients)
      .set({ enabled, updatedAt: new Date() })
      .where(eq(oidcClients.id, client.id)),
    ...sessions.statements,
    insertOidcAudit(db, {
      eventType: enabled ? "client.enabled" : "client.disabled",
      actorUserId,
      clientId: client.id,
    }),
  ]);
  waitUntil(sendBackchannelLogouts(env, await sessions.after()));
}

/**
 * The statements that follow a change to an app, the same for the admin
 * edit and the deployment's declarations: its access teams are rewritten,
 * and what it had in flight (authorization requests, codes) is dropped so
 * it asks again under the new terms.
 */
export function changedClientStatements(
  db: Database,
  clientId: string,
  accessTeams: { teamId: string; sentAs: string | null }[] | undefined
) {
  return [
    ...(accessTeams
      ? accessTeamStatements(
          db,
          { protocol: "oidc", id: clientId },
          accessTeams
        )
      : []),
    db
      .delete(oidcAuthorizationRequests)
      .where(eq(oidcAuthorizationRequests.clientId, clientId)),
    db
      .delete(oidcAuthorizationCodes)
      .where(eq(oidcAuthorizationCodes.clientId, clientId)),
  ];
}
