import { and, asc, eq, isNotNull, notInArray } from "drizzle-orm";

import { declaredWebhooksSchema } from "../../shared/webhook-declarations";
import { createDb } from "../db/client";
import { users, webhookEndpoints } from "../db/schema";
import { declaredApplier } from "../lib/declared-sync";
import type { DeclaredOutcome } from "../lib/declared-sync";
import { workspaceWebhookEvents } from "../modules";

/**
 * Writes the webhook endpoints declared in alchemy.run.ts (the
 * DECLARED_WEBHOOKS secret) to D1, removing declared ones taken out: on
 * deploy, and once the first administrator exists.
 */
const declaredWebhooks = declaredApplier({
  source: (env) => env.DECLARED_WEBHOOKS ?? "[]",
  apply: applyDeclarations,
});

export const applyDeclaredWebhooks = declaredWebhooks.apply;

async function applyDeclarations(env: Env, source: string) {
  const db = createDb(env.DB);
  const webhooks = declaredWebhooksSchema.parse(JSON.parse(source));
  const known = workspaceWebhookEvents();

  const problems = webhooks.flatMap((webhook) => {
    const unknown = webhook.events.filter((event) => !(event in known));

    return unknown.length
      ? [
          `${webhook.name}: subscribes to events this workspace does not send: ${unknown.join(", ")}`,
        ]
      : [];
  });

  // None is written: one declaration wrong means the deploy is.
  if (problems.length) {
    return { status: "partial", problems } satisfies DeclaredOutcome;
  }

  // Endpoints need an owner; until the first administrator exists there are no events.
  const [owner] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), eq(users.status, "active")))
    .orderBy(asc(users.createdAt))
    .limit(1);

  if (!owner) {
    return { status: "waiting", problems: [] } satisfies DeclaredOutcome;
  }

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

  return { status: "applied", problems: [] } satisfies DeclaredOutcome;
}
