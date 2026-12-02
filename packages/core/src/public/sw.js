// The workspace's logo when it has one: the Worker redirects this stable URL
// to the current logo's versioned icon, or to the OpenWorkspace icon, so the
// worker never needs the app's state or an update when the logo changes.
const NOTIFICATION_ICON = "/api/workspace-logo/icon/192";

// The small status-bar badge stays the OpenWorkspace icon: platforms reduce it
// to a silhouette, which a full-color logo doesn't survive.
const NOTIFICATION_BADGE = "/icons/app-icon-192.png";

// What the share sheet posts to /share (the manifest's share_target) is
// kept here for the /share screen, which reads and clears it: keep in step
// with src/share/shared-content.ts.
const SHARE_CACHE = "open-workspace-share";
const SHARE_ENTRY = "/share/pending";

self.addEventListener("install", (event) => {
  // Every request but the share sheet's goes straight to the network, not
  // through the fetch handler below, where the Static Routing API exists.
  // Elsewhere the handler lets them through.
  event
    .addRoutes?.({
      condition: {
        not: { requestMethod: "POST", urlPattern: { pathname: "/share" } },
      },
      source: "network",
    })
    ?.catch((error) => console.warn("Could not add the routes", error));
  self.skipWaiting();
});

self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim())
);

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);

  if (
    event.request.method !== "POST" ||
    url.origin !== self.location.origin ||
    url.pathname !== "/share"
  ) {
    return;
  }

  event.respondWith(
    (async () => {
      const form = await event.request.formData();
      // Only the latest share is kept.
      await caches.delete(SHARE_CACHE);
      const cache = await caches.open(SHARE_CACHE);
      await cache.put(
        SHARE_ENTRY,
        new Response(form, { headers: { "x-shared-at": String(Date.now()) } })
      );

      return Response.redirect(
        new URL("/share", self.location.origin).href,
        303
      );
    })()
  );
});

self.addEventListener("push", (event) => {
  let payload = { title: "New email", url: "/" };

  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    // A visible fallback is required even if a provider delivered bad data.
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_BADGE,
      data: { url: payload.url || "/" },
    })
  );
});

/** A VAPID public key, as /api/push/config gives it (base64url), as bytes. */
const vapidKeyBytes = (key) => {
  const base64 = (key + "=".repeat((4 - (key.length % 4)) % 4))
    .replaceAll("-", "+")
    .replaceAll("_", "/");

  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
};

const pushRequest = (method, body) =>
  fetch("/api/push/subscriptions", {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

// The browser replaced or dropped this device's subscription (its push
// service rotated it, or it expired): subscribe again with the server's key
// and register the new one, or the device stops getting notifications
// without a word. A browser that only allows subscribing from a click
// refuses here, and the app offers to turn notifications on at its next start.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(
    (async () => {
      let next = event.newSubscription;

      if (!next) {
        const config = await (await fetch("/api/push/config")).json();

        if (!config.publicKey) return;
        next = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: vapidKeyBytes(config.publicKey),
        });
      }

      const { endpoint, keys } = next.toJSON();
      await pushRequest("PUT", { endpoint, keys });

      const old = event.oldSubscription;

      if (old && old.endpoint !== endpoint) {
        await pushRequest("DELETE", { endpoint: old.endpoint });
      }
    })().catch((error) =>
      console.warn("Could not renew the push subscription", error)
    )
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();

  const target = new URL(
    event.notification.data?.url || "/",
    self.location.origin
  );

  if (target.origin !== self.location.origin) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      const existing =
        windows.find((client) => client.focused) ??
        windows.find((client) => client.visibilityState === "visible") ??
        windows[0];

      // The open app goes there itself (`followNotificationClicks`): a
      // reload would lose what is typed in that tab.
      if (existing) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a service worker's Client.postMessage takes no target origin
        existing.postMessage({ type: "open", url: target.href });

        return existing.focus();
      }

      return self.clients.openWindow(target.href);
    })()
  );
});
