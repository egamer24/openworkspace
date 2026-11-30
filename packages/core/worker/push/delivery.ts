import {
  sendPushNotification,
  topicFromString,
  WebPushError,
} from "@mmmike/web-push/send";
import { and, eq, notInArray } from "drizzle-orm";
import { z } from "zod";

import { createDb } from "../db/client";
import type { Database } from "../db/client";
import { sessions, users, webPushSubscriptions } from "../db/schema";
import { sendInBatches } from "../lib/queue";
import {
  isPublicPushEndpoint,
  pushFailureDetails,
  vapidConfiguration,
} from "./vapid";
import type { VapidConfiguration } from "./vapid";

/**
 * What a device shows for a push: the service worker (src/public/sw.js)
 * opens `url` when it is clicked, and a notification with the same `tag`
 * replaces the last one, on the device and while it waits at the push
 * service.
 */
export type PushNotification = {
  title: string;
  body: string;
  /** A path in the app, e.g. "/mail/…"; another origin's URL is not opened. */
  url: string;
  tag?: string;
};

const notificationSchema = z.object({
  title: z.string().min(1).max(1000),
  body: z.string().max(2000),
  url: z.string().startsWith("/").max(2048),
  tag: z.string().min(1).max(256).optional(),
}) satisfies z.ZodType<PushNotification>;

/** One device's notification, as `sendPush` queues it. */
const pushJobSchema = z.object({
  subscriptionId: z.string().min(1),
  notification: notificationSchema,
  sentAt: z.number().int().nonnegative(),
});

type PushJob = z.output<typeof pushJobSchema>;

/** A notification is news only for so long; a device offline longer misses it. */
const MAX_PUSH_AGE_MS = 15 * 60 * 1000;

class RetryablePushError extends Error {
  constructor(
    readonly delaySeconds: number,
    cause: unknown
  ) {
    super("Push delivery should be retried", { cause });
  }
}

/**
 * When to try a failed push again: after a timeout, a network error, or
 * the push service's 408, 429 or 5xx, as long as it asks; null for what
 * another try won't fix.
 */
function retryDelaySeconds(cause: unknown) {
  if (
    cause instanceof WebPushError &&
    cause.statusCode !== 408 &&
    cause.statusCode !== 429 &&
    cause.statusCode < 500
  ) {
    return null;
  }

  const timedOut =
    cause instanceof DOMException &&
    (cause.name === "AbortError" || cause.name === "TimeoutError");

  if (
    !(cause instanceof WebPushError) &&
    !(cause instanceof TypeError) &&
    !timedOut
  ) {
    return null;
  }

  const delayMs =
    cause instanceof WebPushError ? (cause.retryAfterMs ?? 30_000) : 30_000;

  return Math.max(1, Math.min(12 * 60 * 60, Math.ceil(delayMs / 1000)));
}

/**
 * Sends a notification to every device on which `userId` turned
 * notifications on, if they are active: one queued job per device, retried
 * on its own, and dropped once it is 15 minutes old. A device whose
 * subscription the push service says is gone (404, 410) is forgotten.
 * Without Web Push configured it does nothing.
 */
export async function sendPush(
  env: Env,
  userId: string,
  notification: PushNotification
) {
  if (!(await vapidConfiguration(env))) return;

  const devices = await createDb(env.DB)
    .select({ id: webPushSubscriptions.id })
    .from(webPushSubscriptions)
    .innerJoin(users, eq(webPushSubscriptions.userId, users.id))
    .where(
      and(eq(webPushSubscriptions.userId, userId), eq(users.status, "active"))
    );

  const sentAt = Date.now();

  await sendInBatches(
    env.WEB_PUSH,
    devices.map(
      ({ id }) =>
        ({ subscriptionId: id, notification, sentAt }) satisfies PushJob
    )
  );
}

async function removeSubscription(env: Env, subscriptionId: string) {
  try {
    await createDb(env.DB)
      .delete(webPushSubscriptions)
      .where(eq(webPushSubscriptions.id, subscriptionId));
  } catch (error) {
    console.error("Could not remove invalid push subscription", error);
  }
}

async function deliver(
  env: Env,
  job: PushJob,
  configuration: VapidConfiguration,
  ageMs: number
) {
  const subscription = await createDb(env.DB)
    .select({
      endpoint: webPushSubscriptions.endpoint,
      p256dh: webPushSubscriptions.p256dh,
      auth: webPushSubscriptions.auth,
    })
    .from(webPushSubscriptions)
    .innerJoin(users, eq(webPushSubscriptions.userId, users.id))
    .where(
      and(
        eq(webPushSubscriptions.id, job.subscriptionId),
        eq(users.status, "active")
      )
    )
    .get();

  if (!subscription) return;

  // Checked again, so a stricter rule covers devices registered before it.
  if (!isPublicPushEndpoint(subscription.endpoint)) {
    await removeSubscription(env, job.subscriptionId);

    return;
  }

  try {
    const delivered = await sendPushNotification(
      {
        endpoint: subscription.endpoint,
        keys: { p256dh: subscription.p256dh, auth: subscription.auth },
      },
      job.notification,
      configuration,
      {
        ttl: Math.max(1, Math.ceil((MAX_PUSH_AGE_MS - ageMs) / 1000)),
        urgency: "high",
        topic: job.notification.tag
          ? await topicFromString(job.notification.tag)
          : undefined,
      }
    );

    if (!delivered) await removeSubscription(env, job.subscriptionId);
  } catch (error) {
    const delaySeconds = retryDelaySeconds(error);

    if (delaySeconds === null) {
      console.error(
        "Push notification delivery was rejected",
        pushFailureDetails(error)
      );

      return;
    }

    throw new RetryablePushError(delaySeconds, error);
  }
}

async function processPushJob(env: Env, job: PushJob) {
  const ageMs = Math.max(0, Date.now() - job.sentAt);

  if (ageMs >= MAX_PUSH_AGE_MS) return;
  const configuration = await vapidConfiguration(env);

  if (!configuration) return;
  await deliver(env, job, configuration, ageMs);
}

/** Core's `web-push` queue: one device's notification per message. */
export async function consumeWebPush(batch: MessageBatch<unknown>, env: Env) {
  await Promise.all(
    batch.messages.map(async (message) => {
      const parsed = pushJobSchema.safeParse(message.body);

      if (!parsed.success) {
        console.error("Ignoring invalid push notification job", parsed.error);
        message.ack();

        return;
      }

      try {
        await processPushJob(env, parsed.data);
        message.ack();
      } catch (error) {
        console.error(
          "Could not deliver push notification",
          pushFailureDetails(
            error instanceof RetryablePushError ? error.cause : error
          )
        );
        message.retry({
          delaySeconds:
            error instanceof RetryablePushError ? error.delaySeconds : 30,
        });
      }
    })
  );
}

/**
 * Some of a person's sessions ended (all of them, when they are revoked):
 * devices on sessions that are gone stop getting notifications, in the
 * batch that deletes them. Those of expired sessions stay; their device
 * moves them when it signs in again.
 */
export function endedSessionPushDeletion(db: Database, userId: string) {
  return db
    .delete(webPushSubscriptions)
    .where(
      and(
        eq(webPushSubscriptions.userId, userId),
        notInArray(
          webPushSubscriptions.sessionId,
          db
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.userId, userId))
        )
      )
    );
}
