import { describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import type { MailboxPushJob } from "@open-workspace/email/shared/mail.ts";
import { z } from "zod";

import { emailQueueRoles } from "../../shared/module.ts";
import { sessionCookie } from "./cookies.ts";
import { readJson } from "./json.ts";
import { drainInbound } from "./mail-flow-helpers.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

type ConsumedPushJob = {
  ack: number;
  retry: number;
  sent: { body: MailboxPushJob }[][];
  pushed: {
    subscriptionId: string;
    sentAt: number;
    notification: { title: string; body: string; url: string; tag?: string };
  }[];
};

/** One job through the Worker's mail push consumer, with what it queued recorded. */
function consumePushJob(
  body: MailboxPushJob,
  options: { vapid?: Record<string, string> } = {}
) {
  return hooks.call<ConsumedPushJob>("realtime.consumePushJob", body, options);
}

/** Signs in the push admin (signing them up the first time); their cookie and id. */
async function signIn() {
  let authentication = await worker.fetch(
    new Request("http://example.test/api/auth/mock/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Push Admin", email: "push@example.test" }),
    })
  );

  const user = required(
    await env.DB.prepare(
      "SELECT id FROM users WHERE name = 'Push Admin' LIMIT 1"
    ).first<{ id: string }>(),
    "the push admin exists"
  );

  if (authentication.status === 409) {
    authentication = await worker.fetch(
      new Request("http://example.test/api/auth/mock/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: user.id }),
      })
    );
  }

  expect(authentication.status).toBe(200);

  return { cookie: sessionCookie(authentication), userId: user.id };
}

/** The push admin with a device that takes notifications, and their mailbox. */
async function registerPushTarget() {
  const { VAPID_PUBLIC_KEY } = await hooks.env("VAPID_PUBLIC_KEY");
  const { cookie, userId } = await signIn();

  const mailboxResponse = await worker.fetch(
    new Request("http://example.test/api/mail/mailboxes", {
      headers: { cookie },
    })
  );

  const body = await readJson(
    mailboxResponse,
    z.object({ mailboxes: z.array(z.looseObject({ id: z.string() })) })
  );

  // The device registers with core, as the app does on every start.
  const registration = await worker.fetch(
    new Request("http://example.test/api/push/subscriptions", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
        keys: { p256dh: VAPID_PUBLIC_KEY, auth: "AAAAAAAAAAAAAAAAAAAAAA" },
      }),
    })
  );

  expect(registration.status).toBe(200);

  const [first] = body.mailboxes;

  return {
    cookie,
    userId,
    mailboxId: required(first, "the push admin has a mailbox").id,
  };
}

function setMailboxNotifications(
  cookie: string,
  mailboxId: string,
  enabled: boolean
) {
  return worker.fetch(
    new Request(
      `http://example.test/api/notifications/preferences/${mailboxId}`,
      {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ enabled }),
      }
    )
  );
}

function dispatchJob(mailboxId: string) {
  return {
    type: "dispatch",
    mailboxId,
    messageId: `msg_${crypto.randomUUID()}`,
    occurredAt: Date.now(),
    sender: "Sender",
    subject: "Queued separately",
  } satisfies MailboxPushJob;
}

describe("new-mail push jobs", () => {
  it("drops notifications that are already older than 15 minutes", async () => {
    expect((await hooks.env("VAPID_PUBLIC_KEY")).VAPID_PUBLIC_KEY).toBeTruthy();

    const { outcomes } = await hooks.queue(emailQueueRoles.pushNotifications, [
      {
        body: {
          type: "dispatch",
          mailboxId: "mbx_stale_push",
          messageId: "msg_stale_push",
          occurredAt: Date.now() - 15 * 60 * 1000 - 1,
          sender: "Sender",
          subject: "Stale notification",
        },
      },
    ]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);
  });

  it("fans out to each person with a device who wants the mailbox's notifications", async () => {
    const { cookie, userId, mailboxId } = await registerPushTarget();

    const queued = await consumePushJob(dispatchJob(mailboxId));

    expect(queued).toMatchObject({ ack: 1, retry: 0 });
    expect(queued.sent).toEqual([
      [
        {
          body: expect.objectContaining({
            type: "notify",
            userId,
            mailboxId,
            mailboxDisplayName: expect.any(String),
          }),
        },
      ],
    ]);

    // Turned off for the mailbox, they are left out.
    expect((await setMailboxNotifications(cookie, mailboxId, false)).ok).toBe(
      true
    );
    expect((await consumePushJob(dispatchJob(mailboxId))).sent).toEqual([]);
    await setMailboxNotifications(cookie, mailboxId, true);
  });

  it("leaves out people without a device", async () => {
    const { userId, mailboxId } = await registerPushTarget();
    await env.DB.prepare("DELETE FROM web_push_subscriptions WHERE user_id = ?")
      .bind(userId)
      .run();

    expect((await consumePushJob(dispatchJob(mailboxId))).sent).toEqual([]);
  });

  it("sends a person's notification to their devices through core", async () => {
    const { userId, mailboxId } = await registerPushTarget();
    const messageId = `push-${crypto.randomUUID()}@sender.test`;

    const { rejection } = await hooks.email({
      from: "sender@sender.test",
      to: "push@example.test",
      raw: [
        "From: Sender <sender@sender.test>",
        "To: push@example.test",
        "Subject: Lunch?",
        `Message-ID: <${messageId}>`,
        "",
        "At noon.",
      ].join("\r\n"),
    });

    expect(rejection).toBeUndefined();
    await drainInbound(mailboxId);

    const email = required(
      await mailbox(mailboxId).getEmailByMessageId(`<${messageId}>`),
      "the message is stored"
    );

    const notified = await consumePushJob({
      type: "notify",
      userId,
      mailboxId,
      messageId: email.id,
      occurredAt: Date.now(),
      sender: "Sender",
      subject: "Lunch?",
      mailboxDisplayName: "Push Admin",
    });

    expect(notified).toMatchObject({ ack: 1, retry: 0 });
    expect(notified.pushed).toEqual([
      {
        subscriptionId: expect.any(String),
        sentAt: expect.any(Number),
        notification: {
          title: "New email in Push Admin",
          body: "Sender · Lunch?",
          url: expect.stringMatching(/^\/mail\//u),
          tag: `message-${email.id}`,
        },
      },
    ]);

    // Read, it is no news.
    await mailbox(mailboxId).setMessageRead(userId, email.id, true);

    const read = await consumePushJob({
      type: "notify",
      userId,
      mailboxId,
      messageId: email.id,
      occurredAt: Date.now(),
      sender: "Sender",
      subject: "Lunch?",
      mailboxDisplayName: "Push Admin",
    });

    expect(read.pushed).toEqual([]);
  });

  it("acknowledges jobs without fanout when the VAPID config is invalid", async () => {
    const { mailboxId } = await registerPushTarget();

    const queued = await consumePushJob(dispatchJob(mailboxId), {
      vapid: {
        VAPID_PUBLIC_KEY: "invalid",
        VAPID_PRIVATE_KEY: "invalid",
        VAPID_SUBJECT: "invalid",
      },
    });

    expect(queued.ack).toBe(1);
    expect(queued.retry).toBe(0);
    expect(queued.sent).toHaveLength(0);
  });
});
