import { z } from "zod";

import { webhookSourceSchema } from "../db/json";
import type { WebhookEventSource } from "../db/json";
import { consumeConcurrently } from "../lib/queue";
import { journalEvent } from "./journal";
import {
  deliverEvent,
  pump,
  pumpSubscriptions,
  recordEventDeliveryFailure,
} from "./subscriptions";

/** A workspace event to journal for MCP clients, queued when it is dispatched. */
export type EventJournalJob = {
  type: "event-journal";
  eventId: string;
  eventType: string;
  occurredAt: number;
  source: WebhookEventSource;
};

const eventQueueJobSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("event-journal"),
    eventId: z.string().min(1),
    eventType: z.string().min(1),
    occurredAt: z.number().int().nonnegative(),
    source: webhookSourceSchema,
  }),
  z.object({
    type: z.literal("event-pump"),
    subscriptionId: z.string().min(1),
  }),
  z.object({ type: z.literal("event-deliver"), deliveryId: z.string().min(1) }),
]);

/** Journals an event, then has each webhook subscription to it read the journal. */
async function journal(env: Env, job: EventJournalJob) {
  // A retry finds it journaled and passes again, for a pass that failed.
  const journaled = await journalEvent(env, job);

  if (journaled) await pumpSubscriptions(env, journaled);
}

/**
 * The MCP_EVENTS queue: journals events, passes over the journal for a
 * webhook subscription, and POSTs to its endpoint. Jobs run at once, so one slow endpoint holds
 * up only its own. A delivery records each failure; its last attempt is
 * final.
 */
export function consumeMcpEvents(batch: MessageBatch, env: Env) {
  return consumeConcurrently(batch, {
    queueName: "MCP event",
    schema: eventQueueJobSchema,
    run: (job, attempts) => {
      if (job.type === "event-journal") return journal(env, job);

      return job.type === "event-pump"
        ? pump(env, job.subscriptionId)
        : deliverEvent(env, job.deliveryId, attempts);
    },
    settled: async (job, cause, attempts) =>
      job.type === "event-deliver" &&
      (await recordEventDeliveryFailure(env, job.deliveryId, attempts, cause)),
    retryBaseSeconds: 10,
  });
}
