import { expect, test } from "playwright/test";

/**
 * A browser with a push service. Chromium under test has none to subscribe
 * with, and reports notifications as blocked whatever was granted, so the
 * permission prompt (answered "Allow") and `PushManager` are replaced: the
 * subscription they hand out is kept in localStorage across reloads.
 */
function fakePushManager() {
  const stored = "e2e-push-subscription";
  const granted = "e2e-notifications-granted";

  Object.defineProperty(Notification, "permission", {
    get: () => (localStorage.getItem(granted) ? "granted" : "default"),
  });

  Notification.requestPermission = () => {
    localStorage.setItem(granted, "1");

    return Promise.resolve("granted");
  };

  const bytes = (length: number, first?: number) => {
    const value = crypto.getRandomValues(new Uint8Array(length));

    if (first !== undefined) value[0] = first;

    return value;
  };

  const subscription = (saved: {
    endpoint: string;
    p256dh: number[];
    auth: number[];
    serverKey: number[];
  }) =>
    ({
      endpoint: saved.endpoint,
      expirationTime: null,
      options: {
        userVisibleOnly: true,
        applicationServerKey: new Uint8Array(saved.serverKey).buffer,
      },
      getKey: (name: PushEncryptionKeyName) =>
        new Uint8Array(name === "p256dh" ? saved.p256dh : saved.auth).buffer,
      toJSON: () => ({ endpoint: saved.endpoint }),
      unsubscribe: () => {
        localStorage.removeItem(stored);

        return Promise.resolve(true);
      },
    }) satisfies PushSubscription;

  const current = () => {
    const saved = localStorage.getItem(stored);

    return saved ? subscription(JSON.parse(saved)) : null;
  };

  PushManager.prototype.getSubscription = function getSubscription() {
    return Promise.resolve(current());
  };

  PushManager.prototype.subscribe = function subscribe(options) {
    const saved = {
      endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${crypto.randomUUID()}`,
      p256dh: [...bytes(65, 4)],
      auth: [...bytes(16)],
      // The app passes the server's key as bytes.
      serverKey:
        options?.applicationServerKey instanceof Uint8Array
          ? [...options.applicationServerKey]
          : [],
    };

    localStorage.setItem(stored, JSON.stringify(saved));

    return Promise.resolve(subscription(saved));
  };
}

test("Settings → Notifications turns this device's notifications on and off", async ({
  page,
}) => {
  await page.addInitScript(fakePushManager);
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);
  await page.goto("/settings/notifications");

  await expect(
    page.getByText("Enable notifications for this browser and device.")
  ).toBeVisible();

  const registered = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/push/subscriptions") &&
      response.request().method() === "PUT"
  );

  await page.getByRole("button", { name: "Enable" }).click();
  expect((await registered).ok()).toBe(true);
  await expect(
    page.getByText("Notifications enabled on this device")
  ).toBeVisible();
  await expect(
    page.getByText("This device can notify you when OpenWorkspace is closed.")
  ).toBeVisible();

  // The app claims the subscription for the session again on every start.
  const claimed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/push/subscriptions") &&
      response.request().method() === "PUT"
  );

  await page.reload();
  expect((await claimed).ok()).toBe(true);
  await expect(page.getByRole("button", { name: "Disable" })).toBeVisible();

  const removed = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/push/subscriptions") &&
      response.request().method() === "DELETE"
  );

  await page.getByRole("button", { name: "Disable" }).click();
  expect((await removed).ok()).toBe(true);
  await expect(
    page.getByText("Notifications disabled on this device")
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Enable" })).toBeVisible();
});

test("a device whose browser dropped its subscription is offered to turn notifications on again", async ({
  page,
}) => {
  await page.addInitScript(fakePushManager);
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);
  await page.goto("/settings/notifications");
  await page.getByRole("button", { name: "Enable" }).click();
  await expect(page.getByRole("button", { name: "Disable" })).toBeVisible();

  // The push service rotated it, say: allowed, but no subscription.
  const dropSubscription = () =>
    page.evaluate(() => localStorage.removeItem("e2e-push-subscription"));

  await dropSubscription();
  await page.goto("/");

  const offer = page.getByText("Notifications are off on this device");
  await expect(offer).toBeVisible();

  const registered = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/push/subscriptions") &&
      response.request().method() === "PUT"
  );

  await page.getByRole("button", { name: "Turn on" }).click();
  expect((await registered).ok()).toBe(true);
  await expect(
    page.getByText("Notifications enabled on this device")
  ).toBeVisible();

  // Kept off, it isn't offered again.
  await dropSubscription();
  await page.reload();
  await expect(offer).toBeVisible();
  await page.getByRole("button", { name: "Keep off" }).click();
  await expect(offer).toBeHidden();
  await page.reload();
  await expect(page.getByRole("heading").first()).toBeVisible();
  await expect(offer).toBeHidden();
});
