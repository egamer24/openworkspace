import { and, asc, eq, isNotNull, notInArray } from "drizzle-orm";

import { declaredWebhooksSchema } from "../../shared/webhook-declarations";
import { createDb } from "../db/client";
import { users, webhookEndpoints } from "../db/schema";
import { declaredSync } from "../lib/declared-sync";
import { workspaceWebhookEvents } from "../modules";

/**
 * Keeps the webhook endpoints declared in alchemy.run.ts (the
 * DECLARED_WEBHOOKS secret) in D1, removing declared ones taken out. Runs
 * before events are dispatched, on the admin pages, and hourly.
 */
const declaredWebhooks = declaredSync({
  key: "webhook_declarations_applied",
  label: "webhooks",
  source: (env) => env.DECLARED_WEBHOOKS ?? "[]",
  apply: applyDeclarations,
});

export const syncDeclaredWebhooks = declaredWebhooks.sync;

async function applyDeclarations(env: Env, source: string) {
  const db = createDb(env.DB);
  const webhooks = declaredWebhooksSchema.parse(JSON.parse(source));
  const known = workspaceWebhookEvents();

  for (const webhook of webhooks) {
    const unknown = webhook.events.filter((event) => !(event in known));

    if (unknown.length) {
      throw new Error(
        `Webhook ${webhook.name} subscribes to events this workspace does not send: ${unknown.join(", ")}`
      );
    }
  }

  // Endpoints need an owner; until the first administrator exists there are no events.
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.status, "active")))
    .orderBy(asc(users.createdAt))
    .limit(1);

  if (!owner) return "waiting";
  const now = new Date();
  await db.batch([
    db.delete(webhookEndpoints).where(
      and(
        isNotNull(webhookEndpoints.managedBy),
        ...(webhooks.length
          ? [
              notInArray(
                webhookEndpoints.id,
                webhooks.map((webhook) => webhook.id)
              ),
            ]
          : [])
      )
    ),
    ...webhooks.map((webhook) => {
      const fields = {
        name: webhook.name,
        url: webhook.url,
        events: webhook.events,
        enabled: webhook.enabled,
        signingSecret: webhook.secret,
        managedBy: "deployment" as const,
        updatedAt: now,
      };

      return db
        .insert(webhookEndpoints)
        .values({
          id: webhook.id,
          ...fields,
          createdByUserId: owner.id,
          createdAt: now,
        })
        .onConflictDoUpdate({ target: webhookEndpoints.id, set: fields });
    }),
  ]);

  return "applied";
}
