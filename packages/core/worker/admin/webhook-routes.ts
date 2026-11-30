import { eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ErrorHandler } from "hono";

import { createDb } from "../db/client";
import { webhookEndpoints } from "../db/schema";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { validationMessage, zValidator } from "../lib/validator";
import {
  webhookChangesSchema,
  webhookEndpointInputSchema,
} from "../webhooks/schemas";
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  listWebhookSettings,
  queueWebhookTest,
  rotateWebhookSecret,
  updateWebhookEndpoint,
  WebhookEndpointLimitError,
  WebhookMailboxError,
} from "../webhooks/service";
import { rejectDeploymentManaged } from "./managed-apps";

/** The webhook settings' `onError`: refusals the service names, else thrown on. */
const webhookError: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof WebhookEndpointLimitError) {
    return apiError(c, 409, "CONFLICT", error.message);
  }

  if (error instanceof WebhookMailboxError) {
    return apiError(c, 403, "FORBIDDEN", error.message);
  }

  throw error;
};

export const webhookAdminRoutes = new Hono<AppEnv>()
  .on(
    ["PUT", "PATCH", "DELETE", "POST"],
    ["/:id", "/:id/rotate-secret"],
    rejectDeploymentManaged("webhook")
  )
  .get("/", async (c) =>
    c.json({
      ok: true as const,
      ...(await listWebhookSettings(createDb(c.env.DB), c.get("user").id)),
    })
  )
  .post("/", zValidator("json", webhookEndpointInputSchema), async (c) => {
    const result = await createWebhookEndpoint(
      createDb(c.env.DB),
      c.get("user").id,
      c.req.valid("json")
    );

    return c.json({ ok: true as const, ...result }, 201);
  })
  .put("/:id", zValidator("json", webhookEndpointInputSchema), async (c) => {
    const webhook = await updateWebhookEndpoint(
      createDb(c.env.DB),
      c.req.param("id"),
      c.get("user").id,
      c.req.valid("json")
    );

    if (!webhook) {
      return apiError(c, 404, "NOT_FOUND", "Webhook endpoint not found");
    }

    return c.json({ ok: true as const, webhook });
  })
  .patch("/:id", zValidator("json", webhookChangesSchema), async (c) => {
    const db = createDb(c.env.DB);
    const id = c.req.param("id");
    const changes = c.req.valid("json");

    const [current] = await db
      .select({
        name: webhookEndpoints.name,
        url: webhookEndpoints.url,
        events: webhookEndpoints.events,
        mailboxIds: webhookEndpoints.mailboxIds,
        enabled: webhookEndpoints.enabled,
      })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, id))
      .limit(1);

    if (!current) {
      return apiError(c, 404, "NOT_FOUND", "Webhook endpoint not found");
    }

    // Mailbox selection and subscribed events are validated together on the current configuration.
    const next = webhookEndpointInputSchema.safeParse({
      ...current,
      ...changes,
    });

    if (!next.success) {
      return apiError(
        c,
        400,
        "BAD_REQUEST",
        validationMessage(next.error.issues)
      );
    }

    const webhook = await updateWebhookEndpoint(
      db,
      id,
      c.get("user").id,
      next.data,
      { changes, previous: current }
    );

    if (!webhook) {
      return apiError(
        c,
        409,
        "CONFLICT",
        "The webhook changed. Reload it and try again."
      );
    }

    return c.json({ ok: true as const, webhook });
  })
  .delete("/:id", async (c) => {
    if (!(await deleteWebhookEndpoint(createDb(c.env.DB), c.req.param("id")))) {
      return apiError(c, 404, "NOT_FOUND", "Webhook endpoint not found");
    }

    return c.json({ ok: true as const });
  })
  .post("/:id/rotate-secret", async (c) => {
    const result = await rotateWebhookSecret(
      createDb(c.env.DB),
      c.req.param("id"),
      c.get("user").id
    );

    if (!result) {
      return apiError(c, 404, "NOT_FOUND", "Webhook endpoint not found");
    }

    return c.json({ ok: true as const, ...result });
  })
  .post("/:id/test", async (c) => {
    const [endpoint] = await createDb(c.env.DB)
      .select({ id: webhookEndpoints.id })
      .from(webhookEndpoints)
      .where(eq(webhookEndpoints.id, c.req.param("id")))
      .limit(1);

    if (!endpoint) {
      return apiError(c, 404, "NOT_FOUND", "Webhook endpoint not found");
    }

    await queueWebhookTest(c.env, endpoint.id);

    return c.json({ ok: true as const }, 202);
  })
  .onError(webhookError);
