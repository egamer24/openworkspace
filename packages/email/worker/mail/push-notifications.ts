import {
  zValidator,
  requireSessionAuth,
  createDb,
  apiError,
  sendInBatches,
  sendPush,
  vapidConfiguration,
} from "@open-workspace/core/module";
import type {
  BatchStatement,
  Database,
  AppEnv,
} from "@open-workspace/core/module";
import { users, webPushSubscriptions } from "@open-workspace/core/schema";
import { and, desc, eq, exists, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import type { MailboxPushJob } from "../../shared/mail";
import { mailPath } from "../../shared/mail-path";
import { mailboxAddressSql, mailboxKindOrderSql } from "../db/mailboxes";
import {
  jmapPushSubscriptions,
  mailboxAccess,
  mailboxes,
  mailboxNotificationPreferences,
} from "../db/schema";
import { deliverJmapStateChange } from "../jmap/push";
import { mailboxStub } from "../mailbox";
import { getMailboxAccess } from "./access";

const notificationPreferenceSchema = z.object({ enabled: z.boolean() });

const pushJobBaseSchema = z.object({
  mailboxId: z.string().min(1),
  messageId: z.string().min(1),
  occurredAt: z.number().int().nonnegative(),
  sender: z.string().min(1).max(500),
  subject: z.string().max(998),
});

const pushJobSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("jmap-state"),
    mailboxId: z.string().min(1),
    state: z.string().min(1).max(100),
    delivered: z.boolean().default(false),
    occurredAt: z.number().int().nonnegative(),
  }),
  pushJobBaseSchema.extend({ type: z.literal("dispatch") }),
  pushJobBaseSchema.extend({
    type: z.literal("notify"),
    userId: z.string().min(1),
    mailboxDisplayName: z.string().min(1).max(500),
  }),
]) satisfies z.ZodType<MailboxPushJob>;

const MAX_PUSH_JOB_AGE_MS = 15 * 60 * 1000;

/** Which of their mailboxes may notify the signed-in person of new mail. */
export const notificationPreferenceRoutes = new Hono<AppEnv>()
  .use("*", requireSessionAuth)
  .get("/preferences", async (c) => {
    const userId = c.get("user").id;

    const rows = await createDb(c.env.DB)
      .select({
        mailboxId: mailboxes.id,
        displayName: mailboxes.displayName,
        address: mailboxAddressSql,
        enabled: mailboxNotificationPreferences.enabled,
      })
      .from(mailboxAccess)
      .innerJoin(mailboxes, eq(mailboxAccess.mailboxId, mailboxes.id))
      .leftJoin(
        mailboxNotificationPreferences,
        and(
          eq(mailboxNotificationPreferences.mailboxId, mailboxAccess.mailboxId),
          eq(mailboxNotificationPreferences.userId, mailboxAccess.userId)
        )
      )
      .where(eq(mailboxAccess.userId, userId))
      .orderBy(
        mailboxKindOrderSql,
        desc(mailboxes.isPrimary),
        mailboxes.displayName
      );

    return c.json({
      ok: true as const,
      preferences: rows.map((row) => ({
        ...row,
        enabled: row.enabled ?? true,
      })),
    });
  })
  .put(
    "/preferences/:mailboxId",
    zValidator("json", notificationPreferenceSchema),
    async (c) => {
      const userId = c.get("user").id;
      const mailboxId = c.req.param("mailboxId");

      if (!(await getMailboxAccess(createDb(c.env.DB), userId, mailboxId))) {
        return apiError(c, 403, "FORBIDDEN", "Mailbox access is required");
      }

      const now = new Date();
      await createDb(c.env.DB)
        .insert(mailboxNotificationPreferences)
        .values({
          mailboxId,
          userId,
          enabled: c.req.valid("json").enabled,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [
            mailboxNotificationPreferences.mailboxId,
            mailboxNotificationPreferences.userId,
          ],
          set: { enabled: c.req.valid("json").enabled, updatedAt: now },
        });

      return c.json({ ok: true as const });
    }
  );

/** A person's sessions were all revoked: their mail apps' JMAP tokens went with them. */
export function deleteUserJmapPushSubscriptions(db: Database, userId: string) {
  return [
    db
      .delete(jmapPushSubscriptions)
      .where(eq(jmapPushSubscriptions.userId, userId)),
  ] satisfies BatchStatement[];
}

/**
 * The active people who may open the mailbox and haven't turned its
 * notifications off; with `userId`, only them. Only people with a device
 * that takes push notifications: the rest have nothing to be told.
 */
function recipients(env: Env, mailboxId: string, userId?: string) {
  const db = createDb(env.DB);

  return db
    .select({ userId: mailboxAccess.userId })
    .from(mailboxAccess)
    .innerJoin(users, eq(mailboxAccess.userId, users.id))
    .leftJoin(
      mailboxNotificationPreferences,
      and(
        eq(mailboxNotificationPreferences.userId, mailboxAccess.userId),
        eq(mailboxNotificationPreferences.mailboxId, mailboxId)
      )
    )
    .where(
      and(
        eq(mailboxAccess.mailboxId, mailboxId),
        userId ? eq(mailboxAccess.userId, userId) : undefined,
        eq(users.status, "active"),
        or(
          isNull(mailboxNotificationPreferences.enabled),
          eq(mailboxNotificationPreferences.enabled, true)
        ),
        exists(
          db
            .select({ id: webPushSubscriptions.id })
            .from(webPushSubscriptions)
            .where(eq(webPushSubscriptions.userId, mailboxAccess.userId))
        )
      )
    );
}

async function dispatchPushJob(
  env: Env,
  job: Extract<MailboxPushJob, { type: "dispatch" }>
) {
  const db = createDb(env.DB);

  const [mailbox, people] = await Promise.all([
    db
      .select({ displayName: mailboxes.displayName })
      .from(mailboxes)
      .where(eq(mailboxes.id, job.mailboxId))
      .limit(1)
      .then((rows) => rows[0]),
    recipients(env, job.mailboxId),
  ]);

  if (!mailbox || !people.length) return;

  // Each person's notification is its own job, retried on its own.
  await sendInBatches(
    env.PUSH_NOTIFICATIONS,
    people.map(
      ({ userId }) =>
        ({
          ...job,
          type: "notify",
          userId,
          mailboxDisplayName: mailbox.displayName,
        }) satisfies MailboxPushJob
    )
  );
}

async function notifyPerson(
  env: Env,
  job: Extract<MailboxPushJob, { type: "notify" }>
) {
  // Asked again: they may have lost the mailbox or turned it off since.
  const [recipient] = await recipients(env, job.mailboxId, job.userId);

  if (!recipient) return;

  // Nothing when they read it already or have the mailbox open.
  const destination = await mailboxStub(env, job.mailboxId).pushDestination(
    job.messageId,
    job.userId
  );

  if (!destination) return;

  await sendPush(env, job.userId, {
    title: `New email in ${job.mailboxDisplayName}`,
    body: `${job.sender} · ${job.subject || "(no subject)"}`,
    url: mailPath(
      job.mailboxId,
      destination.folder,
      destination.conversationId
    ),
    tag: `message-${job.messageId}`,
  });
}

async function processPushJob(env: Env, job: MailboxPushJob) {
  if (Date.now() - job.occurredAt >= MAX_PUSH_JOB_AGE_MS) return;
  // Without Web Push configured there is nothing to send.
  const configuration = await vapidConfiguration(env);

  if (!configuration) return;

  if (job.type === "jmap-state") {
    await deliverJmapStateChange(env, job, configuration);
  } else if (job.type === "dispatch") await dispatchPushJob(env, job);
  else await notifyPerson(env, job);
}

export async function consumePushNotifications(
  batch: MessageBatch<unknown>,
  env: Env
) {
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
        console.error("Could not process push notification job", error);
        message.retry({ delaySeconds: 30 });
      }
    })
  );
}
