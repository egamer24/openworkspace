import { and, eq } from "drizzle-orm";

import { hasWorkspacePermission } from "../../shared/workspace";
import type { Database } from "../db/client";
import { oidcGrants, users } from "../db/schema";
import { jsonObjectSchema } from "../lib/json";
import type { JsonObject } from "../lib/json";
import { OidcError } from "../oidc/errors";
import { coveredScopes } from "../oidc/scopes";
import { assertUserCanUseClient, findEnabledClient } from "../oidc/service";
import type { OfferedEvent } from "./catalog";
import { EventError } from "./errors";
import type { JournalRow } from "./journal";

/** Who subscribes: a person, through an app. */
export type EventPrincipal = { userId: string; clientId: string };

/**
 * What `principal` may read of `event` now, or null when nothing: their
 * account is active, the app still allowed for them and granted the
 * event's scope (and, for a request, its token too), they hold one of the
 * event's permissions, and for an event about a resource (a mailbox), the
 * ones they can open. Checked at subscribe time and again before events go
 * out.
 */
export async function eventReader(
  db: Database,
  principal: EventPrincipal,
  event: OfferedEvent,
  tokenScopes?: readonly string[]
) {
  if (tokenScopes && !tokenScopes.includes(event.scope)) return null;

  const [user] = await db
    .select({
      role: users.role,
      status: users.status,
      permissions: users.permissions,
      granted: oidcGrants.scopes,
    })
    .from(users)
    .innerJoin(
      oidcGrants,
      and(
        eq(oidcGrants.userId, users.id),
        eq(oidcGrants.clientId, principal.clientId)
      )
    )
    .where(eq(users.id, principal.userId))
    .limit(1);

  if (user?.status !== "active") return null;

  if (!coveredScopes(user, user.granted).includes(event.scope)) return null;

  if (
    event.permissions.length &&
    !event.permissions.some((permission) =>
      hasWorkspacePermission(user, permission)
    )
  ) {
    return null;
  }

  try {
    await assertUserCanUseClient(
      db,
      await findEnabledClient(db, principal.clientId),
      principal.userId
    );
  } catch (error) {
    // The app was removed or disabled, or no longer allowed for them; a
    // failed query is thrown on, for the stream or queue job to retry.
    if (error instanceof OidcError) return null;
    throw error;
  }

  if (!event.resource) return { resources: null };

  const { access } = event.resource;

  const rows = await db
    .select({ id: access.resourceId })
    .from(access.from)
    .where(eq(access.userId, principal.userId));

  return { resources: new Set(rows.map((row) => String(row.id))) };
}

export type EventReader = NonNullable<Awaited<ReturnType<typeof eventReader>>>;

/**
 * A subscription's arguments as the event's schema reads them: defaults
 * filled in, unknown keys dropped, resource ids sorted once each. Arguments
 * that mean the same thing are then the same subscription key. Refused as
 * `InvalidParams` when they don't fit the schema.
 */
export function normalizedArguments(
  event: OfferedEvent,
  input: JsonObject | undefined
) {
  const parsed = event.subscriptionArguments.safeParse(input ?? {});

  if (!parsed.success) {
    throw new EventError("InvalidParams", {
      reason: parsed.error.issues[0]?.message ?? "Invalid arguments",
    });
  }

  const name = event.resource?.argument.name;
  const ids = name === undefined ? undefined : parsed.data[name];

  const normalized =
    name !== undefined && Array.isArray(ids)
      ? { ...parsed.data, [name]: [...new Set(ids.map(String))].sort() }
      : parsed.data;

  // Optional arguments left out stay out of the key.
  return jsonObjectSchema.parse(
    Object.fromEntries(
      Object.entries(normalized).filter(([, value]) => value !== undefined)
    )
  );
}

/**
 * A subscription's arguments, normalized (`normalizedArguments`), with
 * resources the person can't open refused as `Forbidden`.
 */
export function subscriptionArguments(
  event: OfferedEvent,
  reader: EventReader,
  input: JsonObject | undefined
) {
  const args = normalizedArguments(event, input);
  const ids = event.resource && args[event.resource.argument.name];

  if (
    event.resource &&
    Array.isArray(ids) &&
    ids.some((id) => !reader.resources?.has(String(id)))
  ) {
    throw new EventError("Forbidden", {
      reason: `Listen only to ${event.resource.label.toLowerCase()} you can open`,
    });
  }

  return args;
}

/** Whether a subscription with `args` gets the journaled event `row`, as `reader`. */
export function receives(
  event: OfferedEvent,
  reader: EventReader,
  args: JsonObject
) {
  // Arguments stored before the schema changed match nothing; a webhook
  // subscription with them is ended before it gets here.
  const parsed = event.subscriptionArguments.safeParse(args);

  const ids =
    parsed.success && event.resource
      ? parsed.data[event.resource.argument.name]
      : undefined;

  const chosen = Array.isArray(ids) ? new Set(ids.map(String)) : null;

  return (row: JournalRow) => {
    if (!parsed.success) return false;

    if (reader.resources) {
      if (row.resourceId === null || !reader.resources.has(row.resourceId)) {
        return false;
      }

      if (chosen && !chosen.has(row.resourceId)) return false;
    }

    return event.matches(row.data, args);
  };
}
