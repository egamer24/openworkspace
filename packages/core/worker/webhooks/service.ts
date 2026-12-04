import { waitUntil } from "cloudflare:workers";
import { and, desc, eq, lt } from "drizzle-orm";

import type { WebhookEventType } from "../../shared/webhooks";
import { createDb } from "../db/client";
import type { Database } from "../db/client";
import type { WebhookEventSource } from "../db/json";
import { webhookDeliveries, webhookEndpoints, users } from "../db/schema";
import { createId } from "../lib/ids";
import { eventResource, workspaceResources } from "../modules";
import type { InstalledResource } from "../modules";
import type { WebhookEndpointInput } from "./schemas";

const MAX_WEBHOOK_ENDPOINTS = 20;
const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const WEBHOOK_ENQUEUE_ATTEMPTS = 3;

export class WebhookEndpointLimitError extends Error {}

/** A resource the person saving an endpoint may not route, or that does not exist. */
export class WebhookResourceError extends Error {}

/** The kinds of resource `events` are about, each once. */
function eventResources(events: readonly string[]) {
  const kinds = new Map<string, InstalledResource>();

  for (const event of events) {
    const resource = eventResource(event);

    if (resource) kinds.set(resource.kind, resource);
  }

  return [...kinds.values()];
}

type ListedResource = Awaited<ReturnType<InstalledResource["list"]>>[number];

/**
 * Of `listed` (`resource`'s), those whose events `userId` may route to a
 * webhook: every one for an active administrator, the ones they can open
 * for an active member, none otherwise. Checked when an endpoint is saved
 * and before each delivery.
 */
async function routableResources(
  db: Database,
  userId: string,
  resource: InstalledResource,
  listed: readonly ListedResource[]
) {
  const [user] = await db
    .select({ role: users.role, status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (user?.status !== "active") return [];

  if (user.role === "admin") return [...listed];

  const { access } = resource;

  const open = await db
    .select({ id: access.resourceId })
    .from(access.from)
    .where(eq(access.userId, userId));

  const ids = new Set(open.map((row) => String(row.id)));

  return listed.filter((item) => ids.has(item.id));
}

/** Whether `owner` may still route `resourceId`'s events (about `resource`) to a webhook. */
export async function webhookMayDeliverResource(
  db: Database,
  owner: string,
  resource: InstalledResource,
  resourceId: string
) {
  const routable = await routableResources(
    db,
    owner,
    resource,
    await resource.list(db)
  );

  return routable.some((item) => item.id === resourceId);
}

async function assertResourcesAllowed(
  db: Database,
  userId: string,
  input: Pick<WebhookEndpointInput, "events" | "resourceIds">
) {
  if (!input.resourceIds.length) return;

  const kinds = eventResources(input.events);

  const routable = await Promise.all(
    kinds.map(async (resource) =>
      routableResources(db, userId, resource, await resource.list(db))
    )
  );

  const ids = new Set(routable.flat().map((item) => item.id));

  if (!input.resourceIds.every((id) => ids.has(id))) {
    throw new WebhookResourceError(
      `Choose ${kinds
        .map((resource) => resource.label.toLowerCase())
        .join(" or ")} you can access`
    );
  }
}

/** Core's events carry their payload; a module's carry what its `webhookSources[kind]` builds it from. */
export type { ModuleWebhookSource, WebhookEventSource } from "../db/json";

export type WebhookDispatchJob = {
  type: "dispatch";
  eventId: string;
  eventType: WebhookEventType | "webhook.test";
  occurredAt: number;
  source: WebhookEventSource;
  endpointId?: string;
};

export type WebhookDeliveryJob = {
  type: "deliver";
  deliveryId: string;
};

/** An event for one module's `on` handler. */
export type ModuleEventJob = {
  type: "module";
  module: string;
  eventId: string;
  eventType: WebhookEventType;
  occurredAt: number;
  source: WebhookEventSource;
};

export type WebhookQueueJob =
  | WebhookDispatchJob
  | WebhookDeliveryJob
  | ModuleEventJob;

export function cleanupExpiredWebhookDeliveries(db: Database) {
  return db
    .delete(webhookDeliveries)
    .where(
      lt(
        webhookDeliveries.createdAt,
        new Date(Date.now() - DELIVERY_RETENTION_MS)
      )
    );
}

function publicEndpoint(endpoint: typeof webhookEndpoints.$inferSelect) {
  const { signingSecret: _signingSecret, ...publicFields } = endpoint;

  return publicFields;
}

/** A Standard Webhooks secret: `whsec_` and 32 random bytes in base64. */
export function signingSecret() {
  return `whsec_${crypto.getRandomValues(new Uint8Array(32)).toBase64()}`;
}

/**
 * The endpoints, their latest deliveries, and the resources (e.g.
 * mailboxes) `viewerId` may choose for events about them. Each endpoint
 * says which of its resources still get events: those the person who saved
 * it may still route.
 */
export async function listWebhookSettings(db: Database, viewerId: string) {
  await cleanupExpiredWebhookDeliveries(db);

  const kinds = workspaceResources();

  const [endpoints, deliveries, owners, listedByKind] = await Promise.all([
    db.select().from(webhookEndpoints).orderBy(webhookEndpoints.name),
    db
      .select({
        id: webhookDeliveries.id,
        webhookId: webhookDeliveries.webhookId,
        eventId: webhookDeliveries.eventId,
        eventType: webhookDeliveries.eventType,
        status: webhookDeliveries.status,
        attempts: webhookDeliveries.attempts,
        responseStatus: webhookDeliveries.responseStatus,
        responseBody: webhookDeliveries.responseBody,
        error: webhookDeliveries.error,
        lastAttemptAt: webhookDeliveries.lastAttemptAt,
        deliveredAt: webhookDeliveries.deliveredAt,
        createdAt: webhookDeliveries.createdAt,
      })
      .from(webhookDeliveries)
      .orderBy(desc(webhookDeliveries.createdAt))
      .limit(50),
    db.select({ id: users.id, name: users.name }).from(users),
    Promise.all(kinds.map((resource) => resource.list(db))),
  ]);

  /** What `userId` may route, of every kind, by id. */
  const routableBy = async (userId: string) =>
    new Set(
      (
        await Promise.all(
          kinds.map((resource, index) =>
            routableResources(db, userId, resource, listedByKind[index] ?? [])
          )
        )
      )
        .flat()
        .map((item) => item.id)
    );

  // Each person who saved an endpoint with resources, once.
  const resourceOwners = [
    ...new Set(
      endpoints.flatMap((endpoint) =>
        endpoint.resourceIds.length ? [endpoint.createdByUserId] : []
      )
    ),
  ];

  const [viewerRoutable, ...ownerRoutable] = await Promise.all([
    routableBy(viewerId),
    ...resourceOwners.map(routableBy),
  ]);

  const ownerAccess = new Map(
    resourceOwners.map((owner, index) => [owner, ownerRoutable[index]])
  );

  const listedById = new Map(
    listedByKind.flatMap((items, index) =>
      items.map((item) => [
        item.id,
        { label: item.label, kind: kinds[index]?.kind },
      ])
    )
  );

  return {
    webhooks: endpoints.map((endpoint) => {
      const access = ownerAccess.get(endpoint.createdByUserId);

      return {
        ...publicEndpoint(endpoint),
        savedBy:
          owners.find((owner) => owner.id === endpoint.createdByUserId)?.name ??
          null,
        resources: endpoint.resourceIds.map((id) => ({
          id,
          /** Null once it is gone, or no longer something events are about. */
          label: listedById.get(id)?.label ?? null,
          kind: listedById.get(id)?.kind ?? null,
          available: Boolean(access?.has(id)),
        })),
      };
    }),
    deliveries,
    /** What the viewer may choose for events about each kind of resource. */
    resources: kinds.map((resource, index) => ({
      kind: resource.kind,
      label: resource.label,
      items: (listedByKind[index] ?? []).filter((item) =>
        viewerRoutable?.has(item.id)
      ),
    })),
  };
}

export async function createWebhookEndpoint(
  db: Database,
  createdByUserId: string,
  input: WebhookEndpointInput,
  /** A restore keeps the endpoint's own. */
  id = createId("whk")
) {
  await assertResourcesAllowed(db, createdByUserId, input);

  const existing = await db
    .select({ id: webhookEndpoints.id })
    .from(webhookEndpoints);

  if (existing.length >= MAX_WEBHOOK_ENDPOINTS) {
    throw new WebhookEndpointLimitError(
      `An account can have at most ${MAX_WEBHOOK_ENDPOINTS} webhook endpoints`
    );
  }

  const secret = signingSecret();
  const now = new Date();

  const endpoint = {
    id,
    ...input,
    signingSecret: secret,
    managedBy: null,
    createdByUserId,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(webhookEndpoints).values(endpoint);

  return { webhook: publicEndpoint(endpoint), signingSecret: secret };
}

/**
 * Saves an endpoint as `savedByUserId`, who then answers for its resources:
 * each must be one they may route, and its events follow their access.
 */
export async function updateWebhookEndpoint(
  db: Database,
  id: string,
  savedByUserId: string,
  input: WebhookEndpointInput,
  patch?: {
    changes: Partial<WebhookEndpointInput>;
    previous: Pick<WebhookEndpointInput, "events" | "resourceIds">;
  }
) {
  // Renaming or turning it off delivers nothing new: its events keep
  // following whose access it did, and a resource deleted since, or one
  // the editor can't route, doesn't stop it.
  const keepsDelivery =
    patch &&
    Object.entries(patch.changes).every(
      ([key, value]) => key === "name" || (key === "enabled" && value === false)
    );

  if (!keepsDelivery) await assertResourcesAllowed(db, savedByUserId, input);

  const [endpoint] = await db
    .update(webhookEndpoints)
    .set({
      ...(patch?.changes ?? input),
      createdByUserId: keepsDelivery ? undefined : savedByUserId,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(webhookEndpoints.id, id),
        // A partial update was validated against this routing selection.
        patch && eq(webhookEndpoints.events, patch.previous.events),
        patch && eq(webhookEndpoints.resourceIds, patch.previous.resourceIds)
      )
    )
    .returning();

  return endpoint ? publicEndpoint(endpoint) : null;
}

export async function deleteWebhookEndpoint(db: Database, id: string) {
  const deleted = await db
    .delete(webhookEndpoints)
    .where(eq(webhookEndpoints.id, id))
    .returning({ id: webhookEndpoints.id });

  return deleted.length > 0;
}

/**
 * A new signing secret, for someone who may route each of its resources:
 * the secret signs their events as from this workspace.
 */
export async function rotateWebhookSecret(
  db: Database,
  id: string,
  userId: string
) {
  const [current] = await db
    .select({
      events: webhookEndpoints.events,
      resourceIds: webhookEndpoints.resourceIds,
    })
    .from(webhookEndpoints)
    .where(eq(webhookEndpoints.id, id))
    .limit(1);

  if (!current) return null;

  await assertResourcesAllowed(db, userId, current);

  const secret = signingSecret();

  const [endpoint] = await db
    .update(webhookEndpoints)
    .set({ signingSecret: secret, updatedAt: new Date() })
    .where(eq(webhookEndpoints.id, id))
    .returning();

  return endpoint
    ? { webhook: publicEndpoint(endpoint), signingSecret: secret }
    : null;
}

export function queueWebhookEvent(
  env: Env,
  input: Omit<WebhookDispatchJob, "type">
) {
  return env.WEBHOOKS.send({
    type: "dispatch",
    ...input,
  } satisfies WebhookDispatchJob);
}

/**
 * Runs `task` until it succeeds, at most `WEBHOOK_ENQUEUE_ATTEMPTS` times.
 * Queue ingress stays isolated from the operation that produced the event,
 * but brief producer failures get more than one chance.
 */
async function queueWithRetries<Result>(
  task: (eventId: string) => Promise<Result>,
  eventId: string,
  attempt = 1
) {
  try {
    await task(eventId);
  } catch (error) {
    if (attempt < WEBHOOK_ENQUEUE_ATTEMPTS) {
      return queueWithRetries(task, eventId, attempt + 1);
    }

    console.error("Could not queue webhook event", error);
  }
}

/** Queues the event after the response (`waitUntil`), retried as above. */
export function deferWebhookTask<Result>(
  task: (eventId: string) => Promise<Result>
) {
  waitUntil(queueWithRetries(task, createId("evt")));
}

/** A person as `user.*` events carry them; null for someone not there. */
export async function userWebhookData(db: Database, userId: string) {
  const [user] = await db
    .select({
      id: users.id,
      name: users.name,
      role: users.role,
      status: users.status,
      createdAt: users.createdAt,
      updatedAt: users.updatedAt,
      email: users.email,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return user
    ? {
        ...user,
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
      }
    : null;
}

export async function queueUserWebhookEvent(
  env: Env,
  eventType: "user.joined" | "user.updated",
  userId: string,
  eventId: string
) {
  const user = await userWebhookData(createDb(env.DB), userId);

  if (!user) return;
  await queueWebhookEvent(env, {
    eventId,
    eventType,
    occurredAt: Date.now(),
    source: { kind: "data", data: { user } },
  });
}

/**
 * `user.deleted` for a person who was erased, as `userWebhookData` read
 * them before: their row is gone by the time it is sent.
 */
export async function queueUserDeletedEvent(
  env: Env,
  user: NonNullable<Awaited<ReturnType<typeof userWebhookData>>>,
  eventId: string
) {
  await queueWebhookEvent(env, {
    eventId,
    eventType: "user.deleted",
    occurredAt: Date.now(),
    source: { kind: "data", data: { user } },
  });
}

export function queueWebhookTest(env: Env, endpointId: string) {
  const now = Date.now();

  return queueWebhookEvent(env, {
    eventId: createId("evt"),
    eventType: "webhook.test",
    occurredAt: now,
    endpointId,
    source: {
      kind: "data",
      data: {
        message: "OpenWorkspace webhook test",
        sentAt: new Date(now).toISOString(),
      },
    },
  });
}
