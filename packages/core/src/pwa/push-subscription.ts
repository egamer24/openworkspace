import type { PushSubscriptionData } from "@mmmike/web-push/client";
import { toast } from "sonner";

import { api, responseJson } from "../lib/api";
import { pushKeyMatches } from "./push-key";

const SERVICE_WORKER_READY_TIMEOUT_MS = 10_000;

/** Set when the person turned this device's notifications off, so the app doesn't offer them again. */
const TURNED_OFF_KEY = "openworkspace-push-off";

function turnedOff() {
  try {
    return localStorage.getItem(TURNED_OFF_KEY) === "1";
  } catch {
    return false;
  }
}

function setTurnedOff(off: boolean) {
  try {
    if (off) localStorage.setItem(TURNED_OFF_KEY, "1");
    else localStorage.removeItem(TURNED_OFF_KEY);
  } catch {
    // Without storage the offer just comes back on the next start.
  }
}

let offered = false;

/**
 * Notifications are allowed here but the browser has no subscription: it
 * dropped it (a push service rotates them; some browsers only resubscribe
 * on a click). Offers to turn them on again, once per start.
 */
async function offerToTurnOnAgain() {
  if (offered || turnedOff()) return;
  offered = true;

  const config = await responseJson(await api.api.push.config.$get());
  const { publicKey } = config;

  if (!publicKey) return;

  toast("Notifications are off on this device", {
    description: "This browser stopped getting them.",
    duration: Number.POSITIVE_INFINITY,
    action: {
      label: "Turn on",
      onClick: () => {
        enableCurrentPushSubscription(publicKey)
          .then(() => toast.success("Notifications enabled on this device"))
          .catch((error: Error) => toast.error(error.message));
      },
    },
    cancel: { label: "Keep off", onClick: () => setTurnedOff(true) },
  });
}

function pushIsSupported() {
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

async function activeServiceWorkerRegistration() {
  const current = await navigator.serviceWorker.getRegistration();

  if (current?.active) return current;

  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          reject(new Error("The notification service is unavailable"));
        }, SERVICE_WORKER_READY_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function currentBrowserPushSubscription() {
  if (!pushIsSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration();

  return registration?.pushManager.getSubscription() ?? null;
}

async function serializedSubscription(subscription: PushSubscription) {
  const client = await import("@mmmike/web-push/client");

  return client.serializeSubscription(subscription);
}

async function bindPushSubscription(subscription: PushSubscriptionData) {
  await responseJson(
    await api.api.push.subscriptions.$put({ json: subscription })
  );
}

async function removeServerPushSubscription(endpoint: string) {
  await responseJson(
    await api.api.push.subscriptions.$delete({
      json: { endpoint },
    })
  );
}

/**
 * This browser's subscription for the server's current VAPID key: `current`
 * when it was made with that key, else a new one in its place. A stage that
 * is recreated has new keys, and the push service refuses what the server
 * signs for a subscription made with the old ones.
 */
async function subscriptionForKey(
  registration: ServiceWorkerRegistration,
  current: PushSubscription | null,
  publicKey: string
) {
  const { urlBase64ToUint8Array } = await import("@mmmike/web-push/vapid");
  const serverKey = urlBase64ToUint8Array(publicKey);

  if (
    current &&
    pushKeyMatches(current.options.applicationServerKey, serverKey)
  ) {
    return current;
  }

  if (current) {
    await removeServerPushSubscription(current.endpoint);
    // The browser has one subscription per service worker; another key needs it gone first.
    await current.unsubscribe();
  }

  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: serverKey,
  });
}

/**
 * Before sign-out, stops this device getting the account's notifications.
 * The browser keeps its subscription, so the next person to sign in on this
 * device can claim it.
 */
export async function removePushSubscriptionForSignOut() {
  let endpoint: string | undefined;

  try {
    endpoint = (await currentBrowserPushSubscription())?.endpoint;
  } catch {
    // Sign-out must not depend on browser push APIs being healthy; the
    // session is revoked even when this device cannot identify itself.
    return;
  }

  if (endpoint) await removeServerPushSubscription(endpoint);
}

/** On sign-in or reconnect, claim this browser's subscription for the current session. */
export async function syncCurrentPushSubscription() {
  if (!pushIsSupported()) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const current = await registration?.pushManager.getSubscription();

  if (!registration) return;

  if (!current) {
    if (Notification.permission === "granted") await offerToTurnOnAgain();

    return;
  }

  if (Notification.permission === "denied") {
    await removeServerPushSubscription(current.endpoint);

    return;
  }

  if (Notification.permission !== "granted") return;

  const config = await responseJson(await api.api.push.config.$get());

  if (!config.publicKey) return;

  const subscription = await subscriptionForKey(
    registration,
    current,
    config.publicKey
  );

  await bindPushSubscription(await serializedSubscription(subscription));
}

/** Inspect this browser without registering it again just to display the settings. */
export async function currentPushRegistrationStatus(publicKey: string) {
  if (!pushIsSupported()) return "unsupported" as const;

  if (Notification.permission === "denied") return "denied" as const;

  if (Notification.permission !== "granted") return "prompt" as const;

  const subscription = await currentBrowserPushSubscription();

  if (!subscription) return "prompt" as const;

  const { urlBase64ToUint8Array } = await import("@mmmike/web-push/vapid");

  return pushKeyMatches(
    subscription.options.applicationServerKey,
    urlBase64ToUint8Array(publicKey)
  )
    ? ("enabled" as const)
    : ("prompt" as const);
}

export async function enableCurrentPushSubscription(publicKey: string) {
  if (!pushIsSupported()) {
    throw new Error("Push is not supported on this device");
  }

  if ((await Notification.requestPermission()) !== "granted") {
    throw new Error("Notification permission was denied");
  }

  const registration = await activeServiceWorkerRegistration();

  const current = await registration.pushManager.getSubscription();

  const subscription = await subscriptionForKey(
    registration,
    current,
    publicKey
  );

  try {
    await bindPushSubscription(await serializedSubscription(subscription));
  } catch (error) {
    // Settings reads browser state. Roll back a new subscription if the server never confirmed it.
    if (subscription !== current) await subscription.unsubscribe();
    throw error;
  }

  setTurnedOff(false);
}

export async function disableCurrentPushSubscription() {
  setTurnedOff(true);
  const subscription = await currentBrowserPushSubscription();

  if (!subscription) return { browserUnsubscribed: true };

  await removeServerPushSubscription(subscription.endpoint);
  let browserUnsubscribed = false;

  try {
    browserUnsubscribed = await subscription.unsubscribe();
  } catch {
    // The account mapping is already gone, which is the security boundary.
  }

  return { browserUnsubscribed };
}
