import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { mailboxAddressSql } from "../db/mailboxes";
import {
  mailboxes,
  oidcClientAccess,
  oidcClientAccessTeams,
  oidcClients,
  samlApplicationAccess,
  samlApplicationAccessTeams,
  samlApplications,
  scimConnections,
  scimRejections,
  scimResources,
  teamMembership,
  teams,
  users,
} from "../db/schema";
import { inJsonList } from "../lib/batch";
import { hashToken } from "../lib/crypto";
import { createId } from "../lib/ids";
import { jsonValueSchema } from "../lib/json";
import type { JsonValue } from "../lib/json";
import { sendInBatches } from "../lib/queue";

/**
 * SCIM 2.0 (RFC 7643, RFC 7644) provisioning. Each run compares what the
 * application should hold with what this workspace last sent it, and sends
 * only the difference:
 *
 * - people with access are created or updated; people who lose it are
 *   deactivated (active: false), and deleted only once they leave the workspace;
 * - the teams that give access become groups with those people as members
 *   (not the Everyone team, which says nothing about anyone).
 */

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

const LEASE_MS = 5 * 60_000;

/** Requests per run; a larger change continues in the next queue message. */
const REQUESTS_PER_RUN = 200;
const REQUEST_TIMEOUT_MS = 15_000;
const ERROR_EXCERPT_LENGTH = 300;

export type ScimSyncJob = { type: "scim-sync"; connectionId: string };

export class ScimHttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
    path: string,
    body: string
  ) {
    super(
      `${method} ${path} returned HTTP ${status}${body ? `: ${body}` : ""}`
    );
    this.name = "ScimHttpError";
  }

  /** The application rejected this one resource; others may still go through. */
  get rejectsResource() {
    return this.status === 400 || this.status === 409 || this.status === 422;
  }
}

class RequestBudgetSpent extends Error {}

function scimBaseUrl(value: string) {
  return new URL(value).href.replace(/\/+$/u, "");
}

export class ScimClient {
  private requests = 0;

  /** Requests sent so far in this run. */
  get sent() {
    return this.requests;
  }

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly budget = Number.POSITIVE_INFINITY,
    /** No request starts that could outlast this (the run's lease). */
    private readonly deadline = Number.POSITIVE_INFINITY
  ) {}

  async list(path: string) {
    const page = listResponseSchema.safeParse(await this.send("GET", path));

    if (!page.success) {
      throw new Error(`GET ${path} did not return a SCIM list response`);
    }

    return page.data.Resources ?? [];
  }

  /** Sends one request; the answer's JSON, or null when it has none. */
  async send(method: string, path: string, body?: ScimRequestBody) {
    if (
      this.requests >= this.budget ||
      Date.now() + REQUEST_TIMEOUT_MS > this.deadline
    ) {
      throw new RequestBudgetSpent();
    }

    this.requests += 1;

    const headers = new Headers({
      authorization: `Bearer ${this.token}`,
      accept: "application/scim+json, application/json",
    });

    if (body !== undefined) {
      headers.set("content-type", "application/scim+json");
    }

    let response: Response;

    try {
      response = await this.fetcher(`${scimBaseUrl(this.baseUrl)}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }

    const text = await response.text();

    if (!response.ok) {
      throw new ScimHttpError(
        response.status,
        method,
        path,
        text.slice(0, ERROR_EXCERPT_LENGTH)
      );
    }

    if (!text) return null;

    try {
      return jsonValueSchema.parse(JSON.parse(text));
    } catch {
      return null;
    }
  }
}

type DesiredUser = { id: string; name: string; email: string };

type DesiredTeam = { id: string; name: string; memberIds: string[] };

type Mapping = typeof scimResources.$inferSelect;

/** RFC 7643 §4.1.1: a User's name, its parts only when known. */
type ScimName = { formatted: string; givenName?: string; familyName?: string };

function userResource(user: DesiredUser) {
  const [givenName, ...rest] = user.name.trim().split(/\s+/u);
  const familyName = rest.join(" ");

  // In this order: the resource's hash is of its JSON.
  const name: ScimName = { formatted: user.name };

  if (givenName) name.givenName = givenName;

  if (familyName) name.familyName = familyName;

  return {
    schemas: [USER_SCHEMA],
    externalId: user.id,
    userName: user.email,
    name,
    displayName: user.name,
    emails: [{ value: user.email, type: "work", primary: true }],
    active: true,
  };
}

function groupResource(team: DesiredTeam, memberRemoteIds: string[]) {
  return {
    schemas: [GROUP_SCHEMA],
    externalId: team.id,
    displayName: team.name,
    members: memberRemoteIds.map((value) => ({ value })),
  };
}

const deactivation = {
  schemas: [PATCH_SCHEMA],
  Operations: [{ op: "replace", value: { active: false } }],
};

type ScimResource =
  | ReturnType<typeof userResource>
  | ReturnType<typeof groupResource>;

type ScimRequestBody = ScimResource | typeof deactivation;

/** A created or found resource: the application's id for it. */
const remoteResourceSchema = z.object({ id: z.string().min(1) });

/** RFC 7644 §3.4.2 allows an empty directory to omit Resources. */
const listResponseSchema = z
  .object({
    Resources: z.array(remoteResourceSchema).optional(),
    totalResults: z.number().int().nonnegative().optional(),
  })
  .refine((page) => page.Resources !== undefined || page.totalResults === 0);

function filterValue(value: string) {
  return `"${value.replaceAll(/["\\]/gu, (character) => `\\${character}`)}"`;
}

function remoteId(body: JsonValue | null | undefined, path: string) {
  const resource = remoteResourceSchema.safeParse(body);

  if (resource.success) return resource.data.id;
  throw new Error(`${path} returned no resource id`);
}

/** Creates a resource, or adopts one the application already has under that name. */
async function createOrAdopt(
  client: ScimClient,
  path: "/Users" | "/Groups",
  resource: ScimResource,
  filter: string,
  /** Remote ids already ours for something else: never adopted. */
  taken: ReadonlySet<string> = new Set()
) {
  try {
    return remoteId(await client.send("POST", path, resource), path);
  } catch (error) {
    if (!(error instanceof ScimHttpError) || error.status !== 409) throw error;

    const [existing] = await client.list(
      `${path}?filter=${encodeURIComponent(filter)}`
    );

    if (!existing) throw error;
    const { id } = existing;

    // Names aren't unique (two teams called Support): one already mapped
    // stays its own team's.
    if (taken.has(id)) throw error;
    await client.send("PUT", `${path}/${encodeURIComponent(id)}`, resource);

    return id;
  }
}

/** Replaces a resource, recreating it when the application lost it. */
async function replace(
  client: ScimClient,
  path: "/Users" | "/Groups",
  id: string,
  resource: ScimResource,
  filter: string,
  /** Remote ids already ours for something else: never adopted. */
  taken: ReadonlySet<string> = new Set()
) {
  try {
    await client.send("PUT", `${path}/${encodeURIComponent(id)}`, resource);

    return id;
  } catch (error) {
    if (!(error instanceof ScimHttpError) || error.status !== 404) throw error;

    return createOrAdopt(client, path, resource, filter, taken);
  }
}

/** Removes a resource; one that is already gone counts as removed. */
async function remove(
  client: ScimClient,
  path: "/Users" | "/Groups",
  id: string
) {
  try {
    await client.send("DELETE", `${path}/${encodeURIComponent(id)}`);
  } catch (error) {
    if (!(error instanceof ScimHttpError) || error.status !== 404) throw error;
  }
}

function resourceHash(resource: ScimResource) {
  return hashToken(JSON.stringify(resource));
}

type Connection = typeof scimConnections.$inferSelect;

/** Provisioning follows sign-in for either kind of SSO application. */
export function scimApplicationEnabled(db: Database) {
  const oidc = db
    .select({ enabled: oidcClients.enabled })
    .from(oidcClients)
    .where(eq(oidcClients.id, scimConnections.oidcClientId));

  const saml = db
    .select({ enabled: samlApplications.enabled })
    .from(samlApplications)
    .where(eq(samlApplications.id, scimConnections.samlApplicationId));

  return sql<boolean>`coalesce(${oidc}, ${saml}, 0)`.mapWith(Boolean);
}

/** The application behind a connection and who it should hold. */
async function desiredState(db: Database, connection: Connection) {
  // A connection belongs to an OIDC client or a SAML app.
  const owner = connection.oidcClientId
    ? ({ protocol: "oidc", id: connection.oidcClientId } as const)
    : connection.samlApplicationId
      ? ({ protocol: "saml", id: connection.samlApplicationId } as const)
      : null;

  if (!owner) throw new Error("SCIM connection has no application");

  const people = db
    .select({ id: users.id, name: users.name, email: mailboxAddressSql })
    .from(users)
    .innerJoin(
      mailboxes,
      and(eq(mailboxes.ownerUserId, users.id), eq(mailboxes.isPrimary, true))
    );

  const desiredUsers: DesiredUser[] =
    owner.protocol === "oidc"
      ? await people
          .innerJoin(oidcClientAccess, eq(oidcClientAccess.userId, users.id))
          .where(eq(oidcClientAccess.clientId, owner.id))
      : await people
          .innerJoin(
            samlApplicationAccess,
            eq(samlApplicationAccess.userId, users.id)
          )
          .where(eq(samlApplicationAccess.applicationId, owner.id));

  const exposedTeams =
    owner.protocol === "oidc"
      ? await db
          .select({ id: teams.id, name: teams.name })
          .from(oidcClientAccessTeams)
          .innerJoin(
            teams,
            and(
              eq(teams.id, oidcClientAccessTeams.teamId),
              eq(teams.everyone, false)
            )
          )
          .where(eq(oidcClientAccessTeams.clientId, owner.id))
      : await db
          .select({ id: teams.id, name: teams.name })
          .from(samlApplicationAccessTeams)
          .innerJoin(
            teams,
            and(
              eq(teams.id, samlApplicationAccessTeams.teamId),
              eq(teams.everyone, false)
            )
          )
          .where(eq(samlApplicationAccessTeams.applicationId, owner.id));

  const memberships = await db
    .select({
      teamId: teamMembership.teamId,
      userId: teamMembership.userId,
    })
    .from(teamMembership)
    .innerJoin(
      users,
      and(eq(users.id, teamMembership.userId), eq(users.status, "active"))
    )
    .where(
      inJsonList(
        teamMembership.teamId,
        exposedTeams.map((team) => team.id)
      )
    );

  const desiredTeams: DesiredTeam[] = exposedTeams.map((team) => ({
    ...team,
    memberIds: memberships
      .filter((membership) => membership.teamId === team.id)
      .map((membership) => membership.userId),
  }));

  return { users: desiredUsers, teams: desiredTeams };
}

/** The connection a run syncs, as the run started: the server it talks to. */
type RunTarget = Pick<Connection, "id" | "baseUrl">;

/**
 * Rows a run writes for its server, kept only while the connection still
 * points there: a move to another server mid-run drops the old server's ids
 * and refusals, and the run (still talking to the old one) must not put
 * them back.
 */
const stillAt = (target: RunTarget) =>
  sql`from ${scimConnections} where ${scimConnections.id} = ${target.id} and ${scimConnections.baseUrl} = ${target.baseUrl}`;

function saveMapping(
  db: Database,
  target: RunTarget,
  kind: Mapping["kind"],
  localId: string,
  values: { remoteId: string; hash: string; active: boolean }
) {
  return db.run(sql`
    insert into ${scimResources} (connection_id, kind, local_id, remote_id, hash, active, updated_at)
    select ${target.id}, ${kind}, ${localId}, ${values.remoteId}, ${values.hash}, ${values.active ? 1 : 0}, ${Date.now()}
    ${stillAt(target)}
    on conflict (connection_id, kind, local_id) do update set
      remote_id = excluded.remote_id,
      hash = excluded.hash,
      active = excluded.active,
      updated_at = excluded.updated_at
  `);
}

function deleteMapping(db: Database, mapping: Mapping) {
  return db
    .delete(scimResources)
    .where(
      and(
        eq(scimResources.connectionId, mapping.connectionId),
        eq(scimResources.kind, mapping.kind),
        eq(scimResources.localId, mapping.localId)
      )
    );
}

type Rejection = typeof scimRejections.$inferSelect;

/**
 * One resource's change, named for the failure it may record. A change that
 * sends a payload names it (`payload`), so a refusal of it is remembered.
 */
type ScimChange = {
  label: string;
  apply: () => Promise<void>;
  payload?: { kind: Mapping["kind"]; localId: string; hash: string };
};

/**
 * A run's state: what it couldn't change (`failures`), the changes it
 * applied (ones that sent a request and weren't refused, so one that got
 * nowhere doesn't queue another at once), and the refusals remembered.
 */
type RunProgress = {
  db: Database;
  target: RunTarget;
  failures: string[];
  applied: number;
  client: ScimClient;
  rejections: Map<string, Rejection>;
};

const rejectionKey = (kind: Mapping["kind"], localId: string) =>
  `${kind} ${localId}`;

/**
 * The change for a payload, or none when the application refused this very
 * payload before: that refusal is reported again without a request.
 */
function unlessRefused(run: RunProgress, change: ScimChange) {
  const { payload } = change;

  const refused =
    payload && run.rejections.get(rejectionKey(payload.kind, payload.localId));

  if (!refused || refused.hash !== payload?.hash) return [change];
  run.failures.push(`${change.label}: ${refused.error}`);

  return [];
}

/**
 * Applies changes one at a time, in order. A change the application
 * rejects is recorded in `failures` (and its payload remembered) and the
 * rest carry on; anything else (a spent request budget, an unreachable
 * server) stops the run.
 */
async function applyInOrder(changes: readonly ScimChange[], run: RunProgress) {
  const { db, target, failures, rejections } = run;

  for (const change of changes) {
    const before = run.client.sent;
    const { payload } = change;
    const key = payload && rejectionKey(payload.kind, payload.localId);

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one request at a time: the run's request budget counts them, the application's rate limits apply, and groups need the people created before them
      await change.apply();

      // A change with nothing to send (someone already deactivated) is no progress.
      if (run.client.sent > before) run.applied += 1;

      if (payload && key && rejections.delete(key)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- as above, in order
        await db
          .delete(scimRejections)
          .where(
            and(
              eq(scimRejections.connectionId, target.id),
              eq(scimRejections.kind, payload.kind),
              eq(scimRejections.localId, payload.localId)
            )
          );
      }
    } catch (error) {
      if (!(error instanceof ScimHttpError) || !error.rejectsResource) {
        throw error;
      }

      failures.push(`${change.label}: ${error.message}`);

      if (!payload || !key) continue;

      const rejectedAt = new Date();

      rejections.set(key, {
        connectionId: target.id,
        ...payload,
        error: error.message,
        rejectedAt,
      });
      // oxlint-disable-next-line eslint/no-await-in-loop -- as above, in order
      await db.run(sql`
        insert into ${scimRejections} (connection_id, kind, local_id, hash, error, rejected_at)
        select ${target.id}, ${payload.kind}, ${payload.localId}, ${payload.hash}, ${error.message}, ${rejectedAt.getTime()}
        ${stillAt(target)}
        on conflict (connection_id, kind, local_id) do update set
          hash = excluded.hash,
          error = excluded.error,
          rejected_at = excluded.rejected_at
      `);
    }
  }
}

/** Which app a SCIM connection belongs to. */
export type ScimOwner =
  | { oidcClientId: string }
  | { samlApplicationId: string };

/** Whether the saved token can be used at this origin. */
export function sameScimServer(left: string, right: string) {
  return new URL(left).origin === new URL(right).origin;
}

type ScimConnectionInput = { enabled: boolean; baseUrl: string };

type SavedScimConnection = {
  connection: Connection;
  changed: boolean;
};

/**
 * The one way an app's SCIM connection is saved, from the admin UI or the
 * deployment's declarations: created, or changed (without `token` the
 * saved one stays). The saved token is only ever sent to its own server, so
 * a new connection, or a move to another server (another origin), is
 * refused only when no token is given; the deployment's declarations always
 * give one. A move starts over there: the old server's ids and refusals are
 * forgotten, so everyone is created on the new one. Another address or
 * token on the same server may take what the last one refused, so its
 * refusals are forgotten then. The saved connection and whether this
 * changed it, or why it was refused.
 */
export async function saveScimConnection(
  db: Database,
  owner: ScimOwner,
  input: ScimConnectionInput & { token: string; verifyTokenChange?: false }
): Promise<SavedScimConnection>;
export async function saveScimConnection(
  db: Database,
  owner: ScimOwner,
  input: ScimConnectionInput & { token?: string; verifyTokenChange?: boolean }
): Promise<SavedScimConnection | { refused: string }>;
export async function saveScimConnection(
  db: Database,
  owner: ScimOwner,
  input: ScimConnectionInput & { token?: string; verifyTokenChange?: boolean }
) {
  const now = new Date();

  const ownedBy =
    "oidcClientId" in owner
      ? eq(scimConnections.oidcClientId, owner.oidcClientId)
      : eq(scimConnections.samlApplicationId, owner.samlApplicationId);

  const [existing] = await db
    .select()
    .from(scimConnections)
    .where(ownedBy)
    .limit(1);

  if (!existing) {
    if (!input.token) {
      return { refused: "Enter the application's SCIM token" };
    }

    const [created] = await db
      .insert(scimConnections)
      .values({
        id: createId("scim"),
        ...owner,
        enabled: input.enabled,
        baseUrl: input.baseUrl,
        token: input.token,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    return { connection: created, changed: true };
  }

  if (!input.token && !sameScimServer(existing.baseUrl, input.baseUrl)) {
    return {
      refused: "The SCIM URL moved to another server; enter the token for it",
    };
  }

  const token = input.token ?? existing.token;

  // With everyone already provisioned, an incremental sync can finish
  // without using the replacement token. Check it before replacing the old one.
  if (input.verifyTokenChange && token !== existing.token) {
    const check = await testScimConnection(input.baseUrl, token);

    if (!check.reachable) return { refused: check.error };
  }

  if (
    existing.baseUrl === input.baseUrl &&
    existing.token === token &&
    existing.enabled === input.enabled
  ) {
    return { connection: existing, changed: false };
  }

  // One host can serve several organizations, each with its own resource IDs.
  const directoryChanged =
    scimBaseUrl(existing.baseUrl) !== scimBaseUrl(input.baseUrl);

  const forget =
    existing.baseUrl === input.baseUrl && existing.token === token
      ? []
      : [forgetScimRejections(db, existing.id)];

  const [[saved]] = await db.batch([
    db
      .update(scimConnections)
      .set({
        enabled: input.enabled,
        baseUrl: input.baseUrl,
        token,
        updatedAt: now,
      })
      .where(eq(scimConnections.id, existing.id))
      .returning(),
    ...forget,
    ...(directoryChanged
      ? [
          db
            .delete(scimResources)
            .where(eq(scimResources.connectionId, existing.id)),
        ]
      : []),
  ]);

  return { connection: saved, changed: true };
}

/** Lets the application be asked again for everything it refused (after "Sync now" or a change of the connection). */
function forgetScimRejections(db: Database, connectionId: string) {
  return db
    .delete(scimRejections)
    .where(eq(scimRejections.connectionId, connectionId));
}

/** Keep remote IDs for replacement, but reapply every managed resource on "Sync now". */
export function resetScimSyncState(db: Database, connectionId: string) {
  return db.batch([
    db
      .update(scimResources)
      .set({ hash: "" })
      .where(eq(scimResources.connectionId, connectionId)),
    forgetScimRejections(db, connectionId),
  ]);
}

/** A person gone from the workspace: their account goes too. */
async function removeUser(db: Database, client: ScimClient, mapping: Mapping) {
  await remove(client, "/Users", mapping.remoteId);
  await deleteMapping(db, mapping);
}

/** A person who lost access but is still in the workspace: deactivated, once. */
async function deactivate(
  db: Database,
  client: ScimClient,
  target: RunTarget,
  mapping: Mapping
) {
  if (mapping.hash === "inactive") return;

  try {
    await client.send(
      "PATCH",
      `/Users/${encodeURIComponent(mapping.remoteId)}`,
      deactivation
    );
  } catch (error) {
    if (!(error instanceof ScimHttpError) || error.status !== 404) {
      throw error;
    }

    await deleteMapping(db, mapping);

    return;
  }

  await saveMapping(db, target, "user", mapping.localId, {
    remoteId: mapping.remoteId,
    hash: "inactive",
    active: false,
  });
}

/**
 * Brings one application up to date. Returns "more" when the request budget
 * ran out first; the caller queues another run.
 */
async function reconcile(
  db: Database,
  connection: Connection,
  client: ScimClient,
  failures: string[]
) {
  const desired = await desiredState(db, connection);

  // Refusals of people and teams no longer sent go; the rest are read.
  const kept = (kind: Mapping["kind"], ids: readonly string[]) =>
    and(
      eq(scimRejections.kind, kind),
      sql`${scimRejections.localId} in (select value from json_each(${JSON.stringify(ids)}))`
    );

  await db.delete(scimRejections).where(
    and(
      eq(scimRejections.connectionId, connection.id),
      sql`not (${or(
        kept(
          "user",
          desired.users.map((user) => user.id)
        ),
        kept(
          "group",
          desired.teams.map((team) => team.id)
        )
      )})`
    )
  );

  const run: RunProgress = {
    db,
    target: connection,
    failures,
    applied: 0,
    client,
    rejections: new Map(
      (
        await db
          .select()
          .from(scimRejections)
          .where(eq(scimRejections.connectionId, connection.id))
      ).map((rejection) => [
        rejectionKey(rejection.kind, rejection.localId),
        rejection,
      ])
    ),
  };

  const mappings = await db
    .select()
    .from(scimResources)
    .where(eq(scimResources.connectionId, connection.id));

  const userMappings = new Map(
    mappings
      .filter((mapping) => mapping.kind === "user")
      .map((mapping) => [mapping.localId, mapping])
  );

  const groupMappings = new Map(
    mappings
      .filter((mapping) => mapping.kind === "group")
      .map((mapping) => [mapping.localId, mapping])
  );

  try {
    // People first, so groups can refer to them.
    const provisioned = new Map<string, string>();

    const desiredUsers = await Promise.all(
      desired.users.map(async (user) => {
        const resource = userResource(user);

        return { user, resource, hash: await resourceHash(resource) };
      })
    );

    const userChanges = desiredUsers.flatMap(({ user, resource, hash }) => {
      const mapping = userMappings.get(user.id);

      // Someone the application already holds stays in their groups, even
      // if it refuses this change of them.
      if (mapping?.active) provisioned.set(user.id, mapping.remoteId);

      if (mapping?.hash === hash) return [];

      const filter = `userName eq ${filterValue(user.email)}`;

      return unlessRefused(run, {
        label: user.email,
        payload: { kind: "user", localId: user.id, hash },
        apply: async () => {
          const id = mapping
            ? await replace(
                client,
                "/Users",
                mapping.remoteId,
                resource,
                filter
              )
            : await createOrAdopt(client, "/Users", resource, filter);

          await saveMapping(db, connection, "user", user.id, {
            remoteId: id,
            hash,
            active: true,
          });
          provisioned.set(user.id, id);
        },
      });
    });

    const desiredUserIds = new Set(desired.users.map((user) => user.id));

    const leaving = [...userMappings.values()].filter(
      (mapping) => !desiredUserIds.has(mapping.localId)
    );

    const stillInWorkspace = new Set(
      (
        await db
          .select({ id: users.id })
          .from(users)
          .where(
            inJsonList(
              users.id,
              leaving.map((mapping) => mapping.localId)
            )
          )
      ).map((user) => user.id)
    );

    await applyInOrder(
      leaving.map((mapping) => ({
        label: `user ${mapping.remoteId}`,
        apply: () =>
          stillInWorkspace.has(mapping.localId)
            ? deactivate(db, client, connection, mapping)
            : removeUser(db, client, mapping),
      })),
      run
    );

    await applyInOrder(userChanges, run);

    const groups = await Promise.all(
      desired.teams.map(async (team) => {
        const members = team.memberIds
          .flatMap((userId) => {
            const id = provisioned.get(userId);

            return id ? [id] : [];
          })
          .sort();

        const resource = groupResource(team, members);

        return { team, resource, hash: await resourceHash(resource) };
      })
    );

    // Remote groups some team already has, as this run goes on.
    const mappedGroups = new Set(
      [...groupMappings.values()].map((mapping) => mapping.remoteId)
    );

    const groupChanges = groups.flatMap(({ team, resource, hash }) => {
      const mapping = groupMappings.get(team.id);

      if (mapping?.hash === hash) return [];
      const filter = `displayName eq ${filterValue(team.name)}`;

      return unlessRefused(run, {
        label: `group ${team.name}`,
        payload: { kind: "group", localId: team.id, hash },
        apply: async () => {
          const id = mapping
            ? await replace(
                client,
                "/Groups",
                mapping.remoteId,
                resource,
                filter,
                mappedGroups
              )
            : await createOrAdopt(
                client,
                "/Groups",
                resource,
                filter,
                mappedGroups
              );

          mappedGroups.add(id);
          await saveMapping(db, connection, "group", team.id, {
            remoteId: id,
            hash,
            active: true,
          });
        },
      });
    });

    const desiredTeamIds = new Set(desired.teams.map((team) => team.id));

    await applyInOrder(
      [...groupMappings.values()].flatMap((mapping) =>
        desiredTeamIds.has(mapping.localId)
          ? []
          : [
              {
                label: `group ${mapping.remoteId}`,
                apply: async () => {
                  await remove(client, "/Groups", mapping.remoteId);
                  await deleteMapping(db, mapping);
                },
              },
            ]
      ),
      run
    );

    await applyInOrder(groupChanges, run);
  } catch (error) {
    // Out of requests: go on at once only if this run got somewhere; one
    // the application refused throughout waits for the hourly sync.
    if (error instanceof RequestBudgetSpent) {
      return run.applied > 0 ? "more" : "done";
    }

    throw error;
  }

  return "done";
}

/** Marks connections as needing a sync and queues one for each. */
export async function requestScimSync(env: Env, connectionIds?: string[]) {
  if (connectionIds?.length === 0) return;

  const db = createDb(env.DB);

  const requested = await db
    .update(scimConnections)
    .set({ syncRequestedAt: new Date() })
    .where(
      and(
        eq(scimConnections.enabled, true),
        scimApplicationEnabled(db),
        connectionIds ? inArray(scimConnections.id, connectionIds) : undefined
      )
    )
    .returning({ id: scimConnections.id });

  await sendInBatches(
    env.IDENTITY_SYNC,
    requested.map(({ id }) => ({
      type: "scim-sync",
      connectionId: id,
    }))
  );
}

/**
 * Runs one sync of a connection unless another is under way; that one runs
 * again when it finishes, because the request is newer than its start.
 */
export async function syncScimConnection(
  env: Env,
  connectionId: string,
  fetcher: typeof fetch = fetch
) {
  const db = createDb(env.DB);
  const startedAt = new Date();

  const [connection] = await db
    .update(scimConnections)
    .set({ leaseUntil: new Date(startedAt.getTime() + LEASE_MS) })
    .where(
      and(
        eq(scimConnections.id, connectionId),
        isNotNull(scimConnections.syncRequestedAt),
        eq(scimConnections.enabled, true),
        scimApplicationEnabled(db),
        or(
          isNull(scimConnections.leaseUntil),
          lt(scimConnections.leaseUntil, startedAt)
        )
      )
    )
    .returning();

  if (!connection?.syncRequestedAt) return "skipped" as const;

  const failures: string[] = [];
  let outcome: "done" | "more";

  try {
    outcome = await reconcile(
      db,
      connection,
      new ScimClient(
        connection.baseUrl,
        connection.token,
        fetcher,
        REQUESTS_PER_RUN,
        // Within the lease, so a slow server can't let a second run overlap.
        startedAt.getTime() + LEASE_MS - REQUEST_TIMEOUT_MS
      ),
      failures
    );
  } catch (error) {
    await db
      .update(scimConnections)
      .set({
        leaseUntil: null,
        lastSyncAt: startedAt,
        lastError: error instanceof Error ? error.message : String(error),
      })
      .where(eq(scimConnections.id, connectionId));
    throw error;
  }

  const finishedAt = new Date();

  const result: Partial<Connection> = {
    leaseUntil: null,
    // A completed pass covers requests made before it started. A partial
    // pass keeps the request pending until its continuation finishes.
    lastSyncAt: outcome === "more" ? connection.lastSyncAt : startedAt,
    lastError: failures.length
      ? `${failures.length} change${failures.length === 1 ? "" : "s"} rejected. ${failures[0]}`
      : null,
  };

  // A run that left changes for the next one has not succeeded yet.
  if (!failures.length && outcome === "done") {
    result.lastSuccessAt = finishedAt;
  }

  const [finished] = await db
    .update(scimConnections)
    .set({
      ...result,
      // Consume only requests covered by this pass. A retry or continuation
      // keeps its request, and a change during the run needs another pass.
      syncRequestedAt:
        outcome === "done"
          ? sql`nullif(${scimConnections.syncRequestedAt}, ${connection.syncRequestedAt.getTime()})`
          : undefined,
    })
    .where(eq(scimConnections.id, connectionId))
    .returning({ syncRequestedAt: scimConnections.syncRequestedAt });

  if (finished?.syncRequestedAt) {
    await env.IDENTITY_SYNC.send({
      type: "scim-sync",
      connectionId,
    } satisfies ScimSyncJob);
  }

  return outcome;
}

/** Checks the URL and token by listing one user. */
export async function testScimConnection(
  baseUrl: string,
  token: string,
  fetcher: typeof fetch = fetch
) {
  try {
    await new ScimClient(baseUrl, token, fetcher).list("/Users?count=1");

    return { reachable: true as const, error: null };
  } catch (error) {
    return {
      reachable: false as const,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
