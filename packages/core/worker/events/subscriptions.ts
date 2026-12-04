import {
  and,
  asc,
  count,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  min,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import {
  eventDeliveries,
  eventEndpointVerifications,
  eventJournal,
  eventSubscriptions,
} from "../db/schema";
import { nonEmptyBatch } from "../lib/batch";
import { hashToken, randomToken } from "../lib/crypto";
import type { JsonObject } from "../lib/json";
import { assertPublicUrl } from "../lib/public-url";
import { sendInBatches } from "../lib/queue";
import { readBounded } from "../lib/stream";
import type { InstalledResource } from "../modules";
import { standardWebhookSignature } from "../webhooks/signature";
import {
  eventReader,
  normalizedArguments,
  receives,
  subscriptionArguments,
} from "./access";
import type { EventPrincipal, EventReader } from "./access";
import { offeredEvent } from "./catalog";
import type { OfferedEvent } from "./catalog";
import { accessRevoked, EventError } from "./errors";
import {
  occurrence,
  parseCursor,
  prunedThrough,
  scanJournal,
  startPosition,
} from "./journal";
import {
  callbackUrl,
  canonicalJson,
  grantedTtlMs,
  isWebhookSecret,
} from "./webhook-rules";

/** Live webhook subscriptions one person may hold, across their apps. */
const MAX_SUBSCRIPTIONS_PER_PERSON = 20;

/** How long a URL that answered the challenge stays verified for a person and app. */
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Challenges are POSTs to a URL the client names, so they are limited: a
 * URL that failed one gets no other from the same person and app for a
 * minute, a person challenges at most so many URLs an hour, and a host
 * receives at most so many a minute from the workspace.
 */
const CHALLENGE_RETRY_MS = 60 * 1000;
const CHALLENGES_PER_PERSON_HOUR = 30;
const CHALLENGES_PER_HOST_MINUTE = 60;

/** How long deliveries are signed with a replaced secret too. */
const SECRET_GRACE_MS = 5 * 60 * 1000;

/** Events one pass over the journal hands a subscription; the next pass takes the rest. */
const EVENTS_PER_PUMP = 100;

/** Deliveries stored but never queued that the hourly pass queues at most. */
const STRANDED_PER_PASS = 1000;

/** How old a delivery without an attempt is before it counts as stranded. */
const STRANDED_AFTER_MS = 10 * 60 * 1000;

/** Attempts per delivery; the queue backs off between them. */
export const MAX_EVENT_DELIVERY_ATTEMPTS = 5;

const DELIVERY_TIMEOUT_MS = 5000;

/** Delivered and failed deliveries are kept this long, for the watermark. */
const DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;

/** What a failed POST is reported as: a category, never the endpoint's answer. */
type DeliveryErrorCategory =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx";

export class EventDeliveryError extends Error {
  constructor(readonly category: DeliveryErrorCategory) {
    super(`Webhook endpoint failed: ${category}`);
    this.name = "EventDeliveryError";
  }
}

/** Queue jobs of webhook subscriptions, on the webhooks queue. */
export type EventPumpJob = { type: "event-pump"; subscriptionId: string };

export type EventDeliveryJob = { type: "event-deliver"; deliveryId: string };

type Subscription = typeof eventSubscriptions.$inferSelect;

type SubscribeParams = {
  name: string;
  arguments?: JsonObject;
  delivery: { mode: "webhook"; url: string; secret: string };
  cursor?: string | null;
  maxAgeMs?: number;
  ttlMs?: number | null;
};

/** What an endpoint answers the verification challenge with. */
const challengeAnswer = z.object({ challenge: z.string() });

/** A subscription's id: derived from who asked, where it delivers and what it listens for. */
async function subscriptionId(
  principal: EventPrincipal,
  url: string,
  name: string,
  args: JsonObject
) {
  const key = canonicalJson([
    principal.userId,
    principal.clientId,
    url,
    name,
    args,
  ]);

  return `sub_${(await hashToken(key)).slice(0, 24)}`;
}

/** An event delivery's `webhook-id`: one per event and subscription, the same on every retry. */
async function eventDeliveryId(subscription: string, seq: number) {
  return `msg_${(await hashToken(`${subscription}\0${seq}`)).slice(0, 32)}`;
}

/**
 * A control envelope's `webhook-id`, `msg_<type>_…`: derived from `key`
 * when it is stored, so the same envelope is never stored twice.
 */
async function controlDeliveryId(type: string, key?: string) {
  const unique = key
    ? (await hashToken(`${type}\0${key}`)).slice(0, 32)
    : randomToken(16);

  return `msg_${type}_${unique}`;
}

/** The category of a POST that failed before an answer, or of a failed delivery. */
function failureCategory(error: Error) {
  if (error instanceof EventDeliveryError) return error.category;

  if (error.name === "TimeoutError" || error.name === "AbortError") {
    return "timeout";
  }

  return /tls|ssl|certificate/iu.test(error.message)
    ? "tls_error"
    : "connection_refused";
}

/** What a failure is reported as; anything but an `Error` as a failed connection. */
function categoryOf(cause: unknown) {
  return cause instanceof Error ? failureCategory(cause) : "connection_refused";
}

function statusCategory(status: number) {
  return status >= 500 ? "http_5xx" : "http_4xx";
}

/**
 * POSTs `body` to a subscription's URL, signed Standard Webhooks style with
 * each secret given (two while one is being replaced). Checked again here,
 * not only at subscribe time, that the host is public. Answers the response
 * or throws an `EventDeliveryError` for a failed connection.
 */
async function post(input: {
  url: string;
  subscriptionId: string;
  webhookId: string;
  secrets: string[];
  body: string;
}) {
  try {
    assertPublicUrl(input.url);
  } catch {
    throw new EventDeliveryError("connection_refused");
  }

  const timestamp = Math.floor(Date.now() / 1000).toString();

  const signatures = await Promise.all(
    input.secrets.map((secret) =>
      standardWebhookSignature(secret, input.webhookId, timestamp, input.body)
    )
  );

  try {
    return await fetch(input.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "OpenWorkspace-Events/1.0",
        "webhook-id": input.webhookId,
        "webhook-timestamp": timestamp,
        "webhook-signature": signatures.join(" "),
        "x-mcp-subscription-id": input.subscriptionId,
      },
      body: input.body,
      // Never followed: a redirect could point inside a network.
      redirect: "manual",
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new EventDeliveryError(categoryOf(error));
  }
}

/**
 * Asks the endpoint to prove it wants deliveries: it echoes a fresh
 * challenge, signed with the client's secret, in a 2xx body. Skipped for a
 * URL this person and app verified within a day.
 */
async function verifyEndpoint(
  db: Database,
  input: {
    principal: EventPrincipal;
    url: string;
    secret: string;
    subscriptionId: string;
  }
) {
  const key = and(
    eq(eventEndpointVerifications.userId, input.principal.userId),
    eq(eventEndpointVerifications.clientId, input.principal.clientId),
    eq(eventEndpointVerifications.url, input.url)
  );

  const [record] = await db
    .select({
      verifiedAt: eventEndpointVerifications.verifiedAt,
      failedAt: eventEndpointVerifications.failedAt,
    })
    .from(eventEndpointVerifications)
    .where(key)
    .limit(1);

  const now = Date.now();

  if (
    record?.verifiedAt &&
    record.verifiedAt.getTime() > now - VERIFICATION_TTL_MS
  ) {
    return;
  }

  // It failed a challenge a moment ago: no other yet. A challenge still in
  // flight (another subscribe to the same URL) is no failure: this one sends
  // its own.
  if (
    record?.failedAt &&
    record.failedAt.getTime() > now - CHALLENGE_RETRY_MS
  ) {
    throw new EventError("CallbackEndpointError", {
      reason: "challenge_failed",
    });
  }

  const { host } = new URL(input.url);

  const [[byPerson], [byHost]] = await Promise.all([
    db
      .select({ count: count() })
      .from(eventEndpointVerifications)
      .where(
        and(
          eq(eventEndpointVerifications.userId, input.principal.userId),
          gt(
            eventEndpointVerifications.attemptedAt,
            new Date(now - 60 * 60 * 1000)
          )
        )
      ),
    db
      .select({ count: count() })
      .from(eventEndpointVerifications)
      .where(
        and(
          eq(eventEndpointVerifications.host, host),
          gt(
            eventEndpointVerifications.attemptedAt,
            new Date(now - CHALLENGE_RETRY_MS)
          )
        )
      ),
  ]);

  if ((byPerson?.count ?? 0) >= CHALLENGES_PER_PERSON_HOUR) {
    throw new EventError("ResourceExhausted", {
      limit: "verifications",
      max: CHALLENGES_PER_PERSON_HOUR,
    });
  }

  if ((byHost?.count ?? 0) >= CHALLENGES_PER_HOST_MINUTE) {
    throw new EventError("ResourceExhausted", {
      limit: "verifications_per_host",
      max: CHALLENGES_PER_HOST_MINUTE,
    });
  }

  // Counted before it is sent, so failures count too.
  await db
    .insert(eventEndpointVerifications)
    .values({
      ...input.principal,
      url: input.url,
      host,
      attemptedAt: new Date(now),
    })
    .onConflictDoUpdate({
      target: [
        eventEndpointVerifications.userId,
        eventEndpointVerifications.clientId,
        eventEndpointVerifications.url,
      ],
      set: { host, attemptedAt: new Date(now) },
    });

  try {
    await challengeEndpoint(input);
  } catch (error) {
    await db
      .update(eventEndpointVerifications)
      .set({ failedAt: new Date() })
      .where(key);

    throw error;
  }

  await db
    .update(eventEndpointVerifications)
    .set({ verifiedAt: new Date(), failedAt: null })
    .where(key);
}

/**
 * Sends one challenge and checks the echo; throws `CallbackEndpointError`
 * with the failure's category when the endpoint doesn't answer it.
 */
async function challengeEndpoint(input: {
  url: string;
  secret: string;
  subscriptionId: string;
}) {
  const challenge = randomToken(32);
  let bytes: Uint8Array;

  try {
    const response = await post({
      url: input.url,
      subscriptionId: input.subscriptionId,
      webhookId: await controlDeliveryId("verification"),
      secrets: [input.secret],
      body: JSON.stringify({ type: "verification", challenge }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new EventError("CallbackEndpointError", {
        reason: statusCategory(response.status),
      });
    }

    // Read under the same timeout: a body that stalls is a timeout too.
    ({ bytes } = await readBounded(response.body, 4096));
  } catch (error) {
    if (error instanceof EventError) throw error;

    throw new EventError("CallbackEndpointError", {
      reason: categoryOf(error),
    });
  }

  let echoed = "";

  try {
    echoed =
      challengeAnswer.safeParse(JSON.parse(new TextDecoder().decode(bytes)))
        .data?.challenge ?? "";
  } catch {
    // Not JSON: no echo.
  }

  // Compared as digests, so the time taken says nothing about the challenge.
  if ((await hashToken(echoed)) !== (await hashToken(challenge))) {
    throw new EventError("CallbackEndpointError", {
      reason: "challenge_failed",
    });
  }
}

/**
 * The cursor a client may persist for a subscription: before its oldest
 * event not yet delivered or given up on, else as far as it was matched.
 */
async function watermark(db: Database, subscription: Subscription) {
  const [pending] = await db
    .select({ seq: min(eventDeliveries.seq) })
    .from(eventDeliveries)
    .where(
      and(
        eq(eventDeliveries.subscriptionId, subscription.id),
        eq(eventDeliveries.status, "pending"),
        isNotNull(eventDeliveries.seq)
      )
    );

  return String(pending?.seq ? pending.seq - 1 : subscription.position);
}

function deliveryStatus(subscription: Subscription) {
  const status: JsonObject = {
    active: true,
    lastDeliveryAt: subscription.lastDeliveryAt?.toISOString() ?? null,
    lastError: subscription.lastError,
  };

  if (subscription.failedSince) {
    status.failedSince = subscription.failedSince.toISOString();
  }

  return status;
}

/** How many live webhook subscriptions a person holds, leaving out `except`. */
async function subscriptionsHeld(
  db: Database,
  userId: string,
  now: Date,
  except?: string
) {
  const [held] = await db
    .select({ count: count() })
    .from(eventSubscriptions)
    .where(
      and(
        eq(eventSubscriptions.userId, userId),
        gt(eventSubscriptions.expiresAt, now),
        isNull(eventSubscriptions.terminatedAt),
        ...(except ? [ne(eventSubscriptions.id, except)] : [])
      )
    );

  return held?.count ?? 0;
}

/**
 * `events/subscribe`: registers or refreshes the webhook subscription its
 * key names. A new one starts at the cursor (now for none) once its URL
 * passed the challenge; a live one keeps delivering where it is, with the
 * new secret and lifetime.
 */
export async function subscribe(
  env: Env,
  principal: EventPrincipal,
  tokenScopes: readonly string[],
  params: SubscribeParams
) {
  const db = createDb(env.DB);
  const event = offeredEvent(params.name);

  if (!event) throw new EventError("NotFound", { kind: "event" });

  const url = callbackUrl(params.delivery.url);

  if (!url) {
    throw new EventError("InvalidParams", {
      reason: "delivery.url must be an https URL on a public host",
    });
  }

  if (!isWebhookSecret(params.delivery.secret)) {
    throw new EventError("InvalidParams", {
      reason:
        "delivery.secret must be whsec_ and the base64 of 24 to 64 random bytes",
    });
  }

  const reader = await eventReader(db, principal, event, tokenScopes);

  if (!reader) throw new EventError("Forbidden", { reason: "Not allowed" });

  const args = subscriptionArguments(event, reader, params.arguments);
  const cursor = parseCursor(params.cursor);
  const id = await subscriptionId(principal, url, event.name, args);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + grantedTtlMs(params.ttlMs));
  const { secret } = params.delivery;

  const [existing] = await db
    .select()
    .from(eventSubscriptions)
    .where(eq(eventSubscriptions.id, id))
    .limit(1);

  if (existing && !existing.terminatedAt && existing.expiresAt > now) {
    const refresh: Partial<Subscription> = {
      secret,
      expiresAt,
      updatedAt: now,
    };

    // Deliveries already on their way verify with the old secret for a while.
    if (existing.secret !== secret) {
      refresh.previousSecret = existing.secret;
      refresh.previousSecretUntil = new Date(now.getTime() + SECRET_GRACE_MS);
    }

    const [refreshed = existing] = await db
      .update(eventSubscriptions)
      .set(refresh)
      .where(eq(eventSubscriptions.id, id))
      .returning();

    return {
      resultType: "complete",
      id,
      refreshBefore: expiresAt.toISOString(),
      cursor: await watermark(db, refreshed),
      truncated: false,
      deliveryStatus: deliveryStatus(refreshed),
    };
  }

  if (
    (await subscriptionsHeld(db, principal.userId, now, id)) >=
    MAX_SUBSCRIPTIONS_PER_PERSON
  ) {
    throw new EventError("ResourceExhausted", {
      limit: "subscriptions",
      max: MAX_SUBSCRIPTIONS_PER_PERSON,
    });
  }

  await verifyEndpoint(db, { principal, url, secret, subscriptionId: id });

  const start = await startPosition(db, {
    eventType: event.name,
    cursor,
    maxAgeMs: params.maxAgeMs,
  });

  const fields = {
    userId: principal.userId,
    clientId: principal.clientId,
    url,
    eventType: event.name,
    arguments: args,
    secret,
    previousSecret: null,
    previousSecretUntil: null,
    expiresAt,
    position: start.position,
    terminatedAt: null,
    lastDeliveryAt: null,
    lastError: null,
    failedSince: null,
    updatedAt: now,
  };

  // A lapsed subscription starts over: what it had pending is not owed.
  await db.batch([
    db.delete(eventDeliveries).where(eq(eventDeliveries.subscriptionId, id)),
    db
      .insert(eventSubscriptions)
      .values({ id, ...fields, createdAt: now })
      .onConflictDoUpdate({ target: eventSubscriptions.id, set: fields }),
  ]);

  // Subscribes running side by side each counted before inserting; counted
  // again with this one in, the person may be over the limit. Then this one
  // goes again (both may, which only refuses one too many).
  if (
    (await subscriptionsHeld(db, principal.userId, now)) >
    MAX_SUBSCRIPTIONS_PER_PERSON
  ) {
    await db.delete(eventSubscriptions).where(eq(eventSubscriptions.id, id));

    throw new EventError("ResourceExhausted", {
      limit: "subscriptions",
      max: MAX_SUBSCRIPTIONS_PER_PERSON,
    });
  }

  await pump(env, id);

  const [subscription] = await db
    .select()
    .from(eventSubscriptions)
    .where(eq(eventSubscriptions.id, id))
    .limit(1);

  return {
    resultType: "complete",
    id,
    refreshBefore: expiresAt.toISOString(),
    cursor: subscription
      ? await watermark(db, subscription)
      : String(start.position),
    truncated: start.truncated,
  };
}

/** `events/unsubscribe`: ends the subscription its key names, now. */
export async function unsubscribe(
  env: Env,
  principal: EventPrincipal,
  params: { name: string; arguments?: JsonObject; delivery: { url: string } }
) {
  const url = callbackUrl(params.delivery.url) ?? params.delivery.url;
  const event = offeredEvent(params.name);

  // The key the subscription was stored under: its arguments normalized,
  // as long as the event still reads them.
  let args = params.arguments ?? {};

  if (event) {
    try {
      args = normalizedArguments(event, params.arguments);
    } catch {
      // Arguments the event no longer takes: the key is the raw ones.
    }
  }

  const id = await subscriptionId(principal, url, params.name, args);

  const deleted = await createDb(env.DB)
    .delete(eventSubscriptions)
    .where(
      and(
        eq(eventSubscriptions.id, id),
        eq(eventSubscriptions.userId, principal.userId),
        eq(eventSubscriptions.clientId, principal.clientId)
      )
    )
    .returning({ id: eventSubscriptions.id });

  if (!deleted.length) {
    throw new EventError("NotFound", { kind: "subscription" });
  }

  return { resultType: "complete" };
}

/**
 * Ends a subscription whose access or event went away: its pending events
 * are dropped and a signed `terminated` envelope tells the endpoint.
 */
async function terminate(
  env: Env,
  subscription: Subscription,
  error: EventError
) {
  const db = createDb(env.DB);

  const envelopeId = await controlDeliveryId("terminated", subscription.id);

  // One envelope per subscription, whichever pass ends it, and all at once.
  // Everything else pending goes, a gap envelope too: nothing may follow
  // `terminated`.
  const ended = await db.batch([
    db
      .update(eventSubscriptions)
      .set({ terminatedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(eventSubscriptions.id, subscription.id),
          isNull(eventSubscriptions.terminatedAt)
        )
      ),
    db
      .delete(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.subscriptionId, subscription.id),
          eq(eventDeliveries.status, "pending"),
          ne(eventDeliveries.id, envelopeId)
        )
      ),
    db
      .insert(eventDeliveries)
      .values({
        id: envelopeId,
        subscriptionId: subscription.id,
        body: { type: "terminated", error: error.toJson() },
      })
      .onConflictDoNothing()
      .returning({ id: eventDeliveries.id }),
  ]);

  // Queued by the pass that stored it; a failed send is left to the hourly
  // `queueStrandedDeliveries`.
  await queueDeliveries(
    env,
    ended[2].map((row) => row.id)
  );
}

/** Queues an attempt at each delivery, in the order given. */
async function queueDeliveries(env: Env, ids: string[]) {
  await sendInBatches(
    env.MCP_EVENTS,
    ids.map(
      (deliveryId) =>
        ({ type: "event-deliver", deliveryId }) satisfies EventDeliveryJob
    )
  );
}

/**
 * Queues deliveries stored a while ago that no attempt was made at: a pass
 * stores them and queues them after, so a failed send leaves them here.
 * Hourly; a delivery queued twice is attempted once.
 */
export async function queueStrandedDeliveries(env: Env) {
  const db = createDb(env.DB);

  const stranded = await db
    .select({ id: eventDeliveries.id })
    .from(eventDeliveries)
    .where(
      and(
        eq(eventDeliveries.status, "pending"),
        eq(eventDeliveries.attempts, 0),
        lt(eventDeliveries.createdAt, new Date(Date.now() - STRANDED_AFTER_MS))
      )
    )
    // Envelopes first, then events in journal order.
    .orderBy(sql`${eventDeliveries.seq} is not null`, asc(eventDeliveries.seq))
    .limit(STRANDED_PER_PASS);

  await queueDeliveries(
    env,
    stranded.map((delivery) => delivery.id)
  );
}

async function liveSubscription(db: Database, id: string) {
  const [subscription] = await db
    .select()
    .from(eventSubscriptions)
    .where(eq(eventSubscriptions.id, id))
    .limit(1);

  return subscription &&
    !subscription.terminatedAt &&
    subscription.expiresAt > new Date()
    ? subscription
    : null;
}

type Allowed =
  | { event: OfferedEvent; reader: EventReader }
  | { error: EventError };

/**
 * Whether the subscription's person may still have it, else why it ends:
 * the event is gone, their access is, or the event's arguments changed so
 * the stored ones no longer fit.
 */
async function stillAllowed(db: Database, subscription: Subscription) {
  const event = offeredEvent(subscription.eventType);
  const fits = event?.subscriptionArguments.safeParse(subscription.arguments);

  const reader =
    event && fits?.success && (await eventReader(db, subscription, event));

  let allowed: Allowed;

  if (!event) {
    allowed = { error: new EventError("NotFound", { kind: "event" }) };
  } else if (fits?.success) {
    allowed = reader ? { event, reader } : { error: accessRevoked() };
  } else {
    allowed = {
      error: new EventError("Unsupported", {
        feature: "inputSchema",
        reason: "schema_changed",
      }),
    };
  }

  return allowed;
}

/**
 * Matches the journal after a subscription's position against it and
 * queues a delivery for each event it gets, in journal order (they may
 * still arrive out of order: the spec makes webhook ordering best-effort,
 * and `timestamp` orders them); a backlog takes several passes. Runs when it is created and for every event of its type,
 * so whichever pass reads an event after it was journaled delivers it.
 */
export async function pump(env: Env, id: string) {
  const db = createDb(env.DB);
  const subscription = await liveSubscription(db, id);

  if (!subscription) return;

  const allowed = await stillAllowed(db, subscription);

  if ("error" in allowed) {
    await terminate(env, subscription, allowed.error);

    return;
  }

  let { position } = subscription;
  const pruned = await prunedThrough(db, subscription.eventType);

  // The queue fell a week behind: tell the endpoint what it missed. Pumps
  // running at once agree on the gap's id, so it goes out once.
  const queued: string[] = [];

  if (position < pruned) {
    position = pruned;

    const [gap] = await db.batch([
      db
        .insert(eventDeliveries)
        .values({
          id: await controlDeliveryId("gap", `${id}\0${pruned}`),
          subscriptionId: id,
          body: { type: "gap", cursor: String(pruned) },
        })
        .onConflictDoNothing()
        .returning({ id: eventDeliveries.id }),
      db
        .update(eventSubscriptions)
        .set({ position: sql`max(${eventSubscriptions.position}, ${pruned})` })
        .where(eq(eventSubscriptions.id, id)),
    ]);

    queued.push(...gap.map((row) => row.id));
  }

  const scan = await scanJournal(db, {
    eventType: subscription.eventType,
    after: position,
    maxEvents: EVENTS_PER_PUMP,
    matches: receives(allowed.event, allowed.reader, subscription.arguments),
  });

  const deliveries = await Promise.all(
    scan.events.map(async (row) => ({
      id: await eventDeliveryId(id, row.seq),
      subscriptionId: id,
      seq: row.seq,
    }))
  );

  const [, ...stored] = await db.batch([
    db
      .update(eventSubscriptions)
      .set({
        position: sql`max(${eventSubscriptions.position}, ${scan.position})`,
      })
      .where(eq(eventSubscriptions.id, id)),
    ...deliveries.map((delivery) =>
      db
        .insert(eventDeliveries)
        .values(delivery)
        .onConflictDoNothing()
        .returning({ id: eventDeliveries.id })
    ),
  ]);

  // Only what this pass stored, so a burst of events doesn't queue the same
  // deliveries over and over. Should the send fail, the hourly
  // `queueStrandedDeliveries` queues them.
  for (const rows of stored) queued.push(...rows.map((row) => row.id));
  await queueDeliveries(env, queued);

  if (scan.hasMore) {
    await env.MCP_EVENTS.send({
      type: "event-pump",
      subscriptionId: id,
    } satisfies EventPumpJob);
  }
}

/** Queues a pass over the journal for each of `ids`. */
async function queuePumps(env: Env, ids: string[]) {
  await sendInBatches(
    env.MCP_EVENTS,
    ids.map(
      (id) =>
        ({ type: "event-pump", subscriptionId: id }) satisfies EventPumpJob
    )
  );
}

/** Live subscriptions, of one event type when named. */
function liveSubscriptions(eventType?: string) {
  return and(
    ...(eventType ? [eq(eventSubscriptions.eventType, eventType)] : []),
    gt(eventSubscriptions.expiresAt, new Date()),
    isNull(eventSubscriptions.terminatedAt)
  );
}

/** Subscriptions whose person can open `id` and that name it or none of `resource`'s. */
function resourceSubscribers(resource: InstalledResource, id: string) {
  const { access } = resource;
  const path = `$.${resource.argument.name}`;

  return [
    sql`exists (select 1 from ${access.from} where ${access.userId} = ${eventSubscriptions.userId} and ${access.resourceId} = ${id})`,
    sql`(json_type(${eventSubscriptions.arguments}, ${path}) is not 'array' or exists (select 1 from json_each(${eventSubscriptions.arguments}, ${path}) where value = ${id}))`,
  ];
}

/**
 * Queues a pass over the journal for the live subscriptions an event just
 * journaled may go to: of its type, and for an event about a resource (a
 * mailbox), held by someone who can open it and naming it or none. Access
 * is checked again in the pass.
 */
export async function pumpSubscriptions(
  env: Env,
  event: {
    eventType: string;
    resource: { resource: InstalledResource; id: string } | null;
  }
) {
  const db = createDb(env.DB);

  const forResource = event.resource
    ? resourceSubscribers(event.resource.resource, event.resource.id)
    : [];

  const subscriptions = await db
    .select({ id: eventSubscriptions.id })
    .from(eventSubscriptions)
    .where(and(liveSubscriptions(event.eventType), ...forResource));

  await queuePumps(
    env,
    subscriptions.map((subscription) => subscription.id)
  );
}

/**
 * Queues a pass for every live subscription, hourly: one an event passed
 * over (another mailbox's) still moves its position on, so it reports no
 * gap when those events are pruned.
 */
export async function pumpAllSubscriptions(env: Env) {
  const db = createDb(env.DB);

  const subscriptions = await db
    .select({ id: eventSubscriptions.id })
    .from(eventSubscriptions)
    .where(liveSubscriptions());

  await queuePumps(
    env,
    subscriptions.map((subscription) => subscription.id)
  );
}

/**
 * What a subscription's endpoint may persist with event `seq`: its own
 * position once every earlier event is delivered or given up on, else
 * just before the oldest that is not.
 */
async function deliveryCursor(db: Database, subscription: string, seq: number) {
  const [earlier] = await db
    .select({ seq: min(eventDeliveries.seq) })
    .from(eventDeliveries)
    .where(
      and(
        eq(eventDeliveries.subscriptionId, subscription),
        eq(eventDeliveries.status, "pending"),
        lt(eventDeliveries.seq, seq)
      )
    );

  return String(earlier?.seq ? earlier.seq - 1 : seq);
}

/** The body a delivery POSTs, or null when it is no longer owed. */
async function deliveryBody(
  env: Env,
  db: Database,
  delivery: typeof eventDeliveries.$inferSelect,
  subscription: Subscription
) {
  if (delivery.seq === null) return delivery.body;

  if (subscription.terminatedAt || subscription.expiresAt <= new Date()) {
    return null;
  }

  // Checked again now: access may have gone since the event was matched.
  const allowed = await stillAllowed(db, subscription);

  if ("error" in allowed) {
    await terminate(env, subscription, allowed.error);

    return null;
  }

  const [row] = await db
    .select()
    .from(eventJournal)
    .where(eq(eventJournal.seq, delivery.seq))
    .limit(1);

  if (
    !row ||
    !receives(allowed.event, allowed.reader, subscription.arguments)(row)
  ) {
    return null;
  }

  return occurrence(
    row,
    await deliveryCursor(db, subscription.id, delivery.seq)
  );
}

async function settle(
  db: Database,
  deliveryId: string,
  attempt: number,
  status: "delivered" | "failed"
) {
  await db
    .update(eventDeliveries)
    .set({ status, attempts: attempt })
    .where(
      and(
        eq(eventDeliveries.id, deliveryId),
        eq(eventDeliveries.status, "pending")
      )
    );
}

/** POSTs one delivery; a failure throws, so the queue retries it. */
export async function deliverEvent(
  env: Env,
  deliveryId: string,
  attempt: number
) {
  const db = createDb(env.DB);

  const [record] = await db
    .select({ delivery: eventDeliveries, subscription: eventSubscriptions })
    .from(eventDeliveries)
    .innerJoin(
      eventSubscriptions,
      eq(eventDeliveries.subscriptionId, eventSubscriptions.id)
    )
    .where(eq(eventDeliveries.id, deliveryId))
    .limit(1);

  if (!record || record.delivery.status !== "pending") return;

  // One attempt at a time, as with the account's webhooks.
  const [claimed] = await db
    .update(eventDeliveries)
    .set({ attempts: attempt })
    .where(
      and(
        eq(eventDeliveries.id, deliveryId),
        eq(eventDeliveries.status, "pending"),
        lt(eventDeliveries.attempts, attempt)
      )
    )
    .returning({ id: eventDeliveries.id });

  if (!claimed) return;
  const { subscription } = record;

  const body = await deliveryBody(env, db, record.delivery, subscription);

  if (!body) {
    await settle(db, deliveryId, attempt, "failed");

    return;
  }

  const now = Date.now();

  const secrets = [
    subscription.secret,
    ...(subscription.previousSecret &&
    (subscription.previousSecretUntil?.getTime() ?? 0) > now
      ? [subscription.previousSecret]
      : []),
  ];

  const response = await post({
    url: subscription.url,
    subscriptionId: subscription.id,
    webhookId: deliveryId,
    secrets,
    body: JSON.stringify(body),
  });

  await response.body?.cancel();

  // A redirect is never followed, so retrying can't help: the endpoint's
  // failure, reported as http_4xx (the spec's categories have no 3xx).
  if (response.status >= 300 && response.status < 400) {
    await db.batch([
      db
        .update(eventDeliveries)
        .set({ status: "failed", attempts: attempt })
        .where(eq(eventDeliveries.id, deliveryId)),
      db
        .update(eventSubscriptions)
        .set({
          lastError: "http_4xx",
          failedSince: sql`coalesce(${eventSubscriptions.failedSince}, ${now})`,
        })
        .where(eq(eventSubscriptions.id, subscription.id)),
    ]);

    return;
  }

  // 410: the receiver doesn't want it; 413: too large to ever be taken.
  if (response.ok || response.status === 410 || response.status === 413) {
    await db.batch([
      db
        .update(eventDeliveries)
        .set({
          status: response.ok ? "delivered" : "failed",
          attempts: attempt,
        })
        .where(eq(eventDeliveries.id, deliveryId)),
      ...(response.ok
        ? [
            db
              .update(eventSubscriptions)
              .set({
                lastDeliveryAt: new Date(now),
                lastError: null,
                failedSince: null,
              })
              .where(eq(eventSubscriptions.id, subscription.id)),
          ]
        : []),
    ]);

    return;
  }

  throw new EventDeliveryError(statusCategory(response.status));
}

/**
 * Records a failed attempt on the subscription; the last one gives the
 * event up. Whether the queue should stop retrying.
 */
export async function recordEventDeliveryFailure(
  env: Env,
  deliveryId: string,
  attempt: number,
  cause: unknown
) {
  const db = createDb(env.DB);
  const final = attempt >= MAX_EVENT_DELIVERY_ATTEMPTS;

  const [delivery] = await db
    .select({ subscriptionId: eventDeliveries.subscriptionId })
    .from(eventDeliveries)
    .where(eq(eventDeliveries.id, deliveryId))
    .limit(1);

  if (!delivery) return true;
  const now = new Date();

  const statements = nonEmptyBatch([
    // Only the endpoint's failures are its status; the server's own are retried quietly.
    ...(cause instanceof EventDeliveryError
      ? [
          db
            .update(eventSubscriptions)
            .set({
              lastError: cause.category,
              failedSince: sql`coalesce(${eventSubscriptions.failedSince}, ${now.getTime()})`,
            })
            .where(eq(eventSubscriptions.id, delivery.subscriptionId)),
        ]
      : []),
    ...(final
      ? [
          db
            .update(eventDeliveries)
            .set({ status: "failed", attempts: attempt })
            .where(
              and(
                eq(eventDeliveries.id, deliveryId),
                eq(eventDeliveries.status, "pending")
              )
            ),
        ]
      : []),
  ]);

  if (statements) await db.batch(statements);

  return final;
}

/** Removes ended and expired subscriptions, settled deliveries, and old verifications. */
export async function cleanupEventSubscriptions(db: Database) {
  const now = Date.now();

  await db.batch([
    // An ended one stays while it still owes a delivery (its terminated
    // envelope), up to a day; the cascade would drop what it owes.
    db.delete(eventSubscriptions).where(
      or(
        lt(eventSubscriptions.expiresAt, new Date(now - DELIVERY_RETENTION_MS)),
        lt(
          eventSubscriptions.terminatedAt,
          new Date(now - DELIVERY_RETENTION_MS)
        ),
        and(
          or(
            lt(eventSubscriptions.expiresAt, new Date(now)),
            isNotNull(eventSubscriptions.terminatedAt)
          ),
          notExists(
            db
              .select({ id: eventDeliveries.id })
              .from(eventDeliveries)
              .where(
                and(
                  eq(eventDeliveries.subscriptionId, eventSubscriptions.id),
                  eq(eventDeliveries.status, "pending")
                )
              )
          )
        )
      )
    ),
    db
      .delete(eventDeliveries)
      .where(
        and(
          ne(eventDeliveries.status, "pending"),
          lt(eventDeliveries.createdAt, new Date(now - DELIVERY_RETENTION_MS))
        )
      ),
    // A record is verified only as of its last challenge, so one whose
    // challenge is a day old neither verifies a URL nor counts to a limit.
    db
      .delete(eventEndpointVerifications)
      .where(
        lt(
          eventEndpointVerifications.attemptedAt,
          new Date(now - VERIFICATION_TTL_MS)
        )
      ),
  ]);
}
