import { urlBase64ToUint8Array } from "@mmmike/web-push/vapid";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import { requireSessionAuth } from "../auth/middleware";
import { createDb } from "../db/client";
import { webPushSubscriptions } from "../db/schema";
import type { AppEnv } from "../env";
import { createId } from "../lib/ids";
import { zValidator } from "../lib/validator";
import { isPublicPushEndpoint, vapidStatus } from "./vapid";

const pushSubscriptionSchema = z.object({
  // The Worker POSTs to the endpoint for every notification, so it must be
  // a public HTTPS URL (isPublicPushEndpoint), never a relay into the network.
  endpoint: z
    .url()
    .max(4096)
    .refine(isPublicPushEndpoint, "Push endpoint must be a public HTTPS URL"),
  keys: z.object({
    p256dh: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => {
        try {
          const key = urlBase64ToUint8Array(value);

          return key.length === 65 && key[0] === 4;
        } catch {
          return false;
        }
      }, "p256dh must be an uncompressed P-256 public key"),
    auth: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => {
        try {
          return urlBase64ToUint8Array(value).length >= 16;
        } catch {
          return false;
        }
      }, "auth must contain at least 16 bytes"),
  }),
});

const subscriptionEndpointSchema = z.object({
  endpoint: z.string().url().max(4096),
});

/**
 * This browser's push subscription, for the signed-in browser only: an
 * OAuth token is not a device.
 */
export const pushRoutes = new Hono<AppEnv>()
  .use("*", requireSessionAuth)
  .get("/config", async (c) => {
    const status = await vapidStatus(c.env);

    return c.json({
      ok: true as const,
      enabled: Boolean(status.configuration),
      publicKey: status.configuration?.publicKey ?? null,
      error: status.error,
    });
  })
  .put(
    "/subscriptions",
    zValidator("json", pushSubscriptionSchema),
    async (c) => {
      const input = c.req.valid("json");
      const now = new Date();
      // Bound to this session, so revoking or signing out of it ends the
      // device's notifications. The app registers again on every start, so
      // after a new sign-in on the device the row follows the new session.
      const sessionId = c.get("sessionId");
      await createDb(c.env.DB)
        .insert(webPushSubscriptions)
        .values({
          id: createId("push"),
          userId: c.get("user").id,
          sessionId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: webPushSubscriptions.endpoint,
          set: {
            userId: c.get("user").id,
            sessionId,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            updatedAt: now,
          },
        });

      return c.json({ ok: true as const });
    }
  )
  .delete(
    "/subscriptions",
    zValidator("json", subscriptionEndpointSchema),
    async (c) => {
      await createDb(c.env.DB)
        .delete(webPushSubscriptions)
        .where(
          and(
            eq(webPushSubscriptions.userId, c.get("user").id),
            eq(webPushSubscriptions.endpoint, c.req.valid("json").endpoint)
          )
        );

      return c.json({ ok: true as const });
    }
  );
