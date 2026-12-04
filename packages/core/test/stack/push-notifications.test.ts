import { describe, expect, it } from "bun:test";

import { required } from "../../shared/invariant.ts";
import { coreQueueRoles } from "../../shared/queues.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";

useFreshWorkspace();

const notification = {
  title: "Reminder",
  body: "Standup in 5 minutes",
  url: "/calendar/evt_1",
  tag: "event-evt_1",
};

/** The session cookie a sign-in sets, as a Cookie header sends it back. */
const sessionCookie = (response: Response) =>
  required(
    response.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );

async function createUser(name: string) {
  const userId = `usr_${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO users (email, id, name, role, status) VALUES (?1 || '@example.test', ?1, ?, 'member', 'active')"
  )
    .bind(userId, name)
    .run();

  return userId;
}

async function login(userId: string) {
  const response = await worker.fetch(
    new Request("http://example.test/api/auth/mock/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId }),
    })
  );

  expect(response.status).toBe(200);

  return sessionCookie(response);
}

/** A browser's subscription keys: a real P-256 key, so a push can be encrypted for it. */
async function browserKeys() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );

  const publicKey = await crypto.subtle.exportKey("raw", pair.publicKey);

  return {
    p256dh: Buffer.from(publicKey).toString("base64url"),
    auth: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
      "base64url"
    ),
  };
}

function putSubscription(
  cookie: string,
  body: { endpoint: string; keys: { p256dh: string; auth: string } }
) {
  return worker.fetch(
    new Request("http://example.test/api/push/subscriptions", {
      method: "PUT",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

/** Signs in a new person and registers a device for them; its endpoint and row id. */
async function registerDevice(userId: string, cookie?: string) {
  const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;

  const response = await putSubscription(cookie ?? (await login(userId)), {
    endpoint,
    keys: await browserKeys(),
  });

  expect(response.status).toBe(200);

  const row = required(
    await env.DB.prepare(
      "SELECT id FROM web_push_subscriptions WHERE endpoint = ?"
    )
      .bind(endpoint)
      .first<{ id: string }>(),
    "the device's subscription is stored"
  );

  return { endpoint, subscriptionId: row.id };
}

function subscriptionExists(subscriptionId: string) {
  return env.DB.prepare("SELECT id FROM web_push_subscriptions WHERE id = ?")
    .bind(subscriptionId)
    .first()
    .then(Boolean);
}

function deliveryJob(subscriptionId: string, sentAt = Date.now()) {
  return { subscriptionId, notification, sentAt };
}

describe("push subscriptions", () => {
  it("tells the browser the server's VAPID key", async () => {
    const { VAPID_PUBLIC_KEY } = await hooks.env("VAPID_PUBLIC_KEY");

    const response = await worker.fetch(
      new Request("http://example.test/api/push/config", {
        headers: { cookie: await login(await createUser("Config User")) },
      })
    );

    expect(await response.json()).toEqual({
      ok: true,
      enabled: true,
      publicKey: VAPID_PUBLIC_KEY,
      error: null,
    });
  });

  it("binds a registration to the current account and removes it", async () => {
    const userId = await createUser("Device User");
    const cookie = await login(userId);
    const { endpoint } = await registerDevice(userId, cookie);

    await expect(
      env.DB.prepare(
        "SELECT user_id AS userId FROM web_push_subscriptions WHERE endpoint = ?"
      )
        .bind(endpoint)
        .first()
    ).resolves.toEqual({ userId });

    const remove = await worker.fetch(
      new Request("http://example.test/api/push/subscriptions", {
        method: "DELETE",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({ endpoint }),
      })
    );

    expect(remove.status).toBe(200);
    await expect(
      env.DB.prepare("SELECT id FROM web_push_subscriptions WHERE endpoint = ?")
        .bind(endpoint)
        .first()
    ).resolves.toBeNull();
  });

  it("rejects malformed browser push keys", async () => {
    const response = await putSubscription(
      await login(await createUser("Bad Keys User")),
      {
        endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
        keys: { p256dh: "not-a-p256-key", auth: "too-short" },
      }
    );

    expect(response.status).toBe(400);
  });

  it("keeps a device's push when a sign-in elsewhere leaves its expired session", async () => {
    const userId = await createUser("Expired Session User");
    const cookie = await login(userId);
    const { subscriptionId } = await registerDevice(userId, cookie);
    await env.DB.prepare("UPDATE sessions SET expires_at = ? WHERE user_id = ?")
      .bind(Date.now() - 1, userId)
      .run();

    await login(userId);

    expect(await subscriptionExists(subscriptionId)).toBe(true);
  });
});

describe("sendPush", () => {
  it("queues one job per device of an active person, none for a disabled one", async () => {
    const userId = await createUser("Two Devices");
    const laptop = await registerDevice(userId);
    const phone = await registerDevice(userId);
    const disabledId = await createUser("Disabled Person");
    await registerDevice(disabledId);
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?")
      .bind(disabledId)
      .run();

    const queued = await hooks.call<{ subscriptionId: string }[]>(
      "push.send",
      userId,
      notification
    );

    expect(queued.map((job) => job.subscriptionId).toSorted()).toEqual(
      [laptop.subscriptionId, phone.subscriptionId].toSorted()
    );
    expect(queued[0]).toMatchObject({ notification });
    expect(
      await hooks.call<unknown[]>("push.send", disabledId, notification)
    ).toEqual([]);
  });

  it("queues nothing when the VAPID configuration is invalid", async () => {
    const userId = await createUser("Invalid VAPID User");
    await registerDevice(userId);

    expect(
      await hooks.call<unknown[]>("push.send", userId, notification, {
        VAPID_PUBLIC_KEY: "invalid",
        VAPID_PRIVATE_KEY: "invalid",
      })
    ).toEqual([]);
  });
});

describe("push delivery", () => {
  it("sends the notification to the device's push service", async () => {
    const { endpoint, subscriptionId } = await registerDevice(
      await createUser("Delivered User")
    );

    internet.handle((request) =>
      request.target.href === endpoint
        ? new Response(null, { status: 201 })
        : undefined
    );

    const { outcomes } = await hooks.queue(coreQueueRoles.webPush, [
      { body: deliveryJob(subscriptionId) },
    ]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);

    const request = internet.requests.find((sent) => sent.url === endpoint);

    expect(request?.method).toBe("POST");
    expect(request?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(request?.headers.get("urgency")).toBe("high");
    // The tag becomes the topic, so a newer push replaces one still waiting.
    expect(request?.headers.get("topic")).toBeTruthy();
    expect(await subscriptionExists(subscriptionId)).toBe(true);
  });

  it("forgets a device whose subscription the push service says is gone", async () => {
    const people = await Promise.all([
      createUser("Gone 404"),
      createUser("Gone 410"),
    ]);

    const devices = await Promise.all(
      people.map((userId) => registerDevice(userId))
    );

    const [notFound, gone] = devices.map((device) => device.endpoint);

    internet.handle((request) =>
      request.target.href === notFound
        ? new Response(null, { status: 404 })
        : request.target.href === gone
          ? new Response(null, { status: 410 })
          : undefined
    );

    const { outcomes } = await hooks.queue(
      coreQueueRoles.webPush,
      devices.map((device) => ({ body: deliveryJob(device.subscriptionId) }))
    );

    expect(outcomes).toEqual([
      { ack: true, retry: false },
      { ack: true, retry: false },
    ]);

    for (const device of devices) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- two reads, in order
      expect(await subscriptionExists(device.subscriptionId)).toBe(false);
    }
  });

  it("retries when the push service is unavailable", async () => {
    const { endpoint, subscriptionId } = await registerDevice(
      await createUser("Retried User")
    );

    internet.handle((request) =>
      request.target.href === endpoint
        ? new Response(null, { status: 503, headers: { "retry-after": "7" } })
        : undefined
    );

    const { outcomes } = await hooks.queue(coreQueueRoles.webPush, [
      { body: deliveryJob(subscriptionId) },
    ]);

    expect(outcomes).toEqual([
      { ack: false, retry: true, retryDelaySeconds: 7 },
    ]);
    expect(await subscriptionExists(subscriptionId)).toBe(true);
  });

  it("drops a notification that is already older than 15 minutes", async () => {
    const { subscriptionId } = await registerDevice(
      await createUser("Stale User")
    );

    internet.reset();

    const { outcomes } = await hooks.queue(coreQueueRoles.webPush, [
      { body: deliveryJob(subscriptionId, Date.now() - 15 * 60 * 1000 - 1) },
    ]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);
    expect(internet.requests).toEqual([]);
  });

  it("drops a stored subscription whose endpoint is not a public HTTPS URL", async () => {
    const userId = await createUser("Relay User");
    const { subscriptionId } = await registerDevice(userId);
    await env.DB.prepare(
      "UPDATE web_push_subscriptions SET endpoint = ? WHERE id = ?"
    )
      .bind("https://10.0.0.5/relay", subscriptionId)
      .run();

    internet.reset();

    const { outcomes } = await hooks.queue(coreQueueRoles.webPush, [
      { body: deliveryJob(subscriptionId) },
    ]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);
    expect(internet.requests).toEqual([]);
    expect(await subscriptionExists(subscriptionId)).toBe(false);
  });

  it("keeps a subscription after a local delivery error", async () => {
    const { subscriptionId } = await registerDevice(
      await createUser("Local Error User")
    );

    // An uncompressed point that isn't on the P-256 curve: encrypting for it
    // fails here, before anything is sent.
    const offCurve = Buffer.from([4, ...Array.from({ length: 64 }, () => 0)]);
    await env.DB.prepare(
      "UPDATE web_push_subscriptions SET p256dh = ? WHERE id = ?"
    )
      .bind(offCurve.toString("base64url"), subscriptionId)
      .run();
    internet.reset();

    const { outcomes } = await hooks.queue(coreQueueRoles.webPush, [
      { body: deliveryJob(subscriptionId) },
    ]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);
    expect(internet.requests).toEqual([]);
    expect(await subscriptionExists(subscriptionId)).toBe(true);
  });
});
