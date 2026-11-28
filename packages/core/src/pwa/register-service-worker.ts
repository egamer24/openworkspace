import { useEffect } from "react";
import { z } from "zod";

export function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener(
    "load",
    () => {
      void navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .catch((error) => {
          console.error("Could not register the service worker", error);
        });
    },
    { once: true }
  );
}

/** What sw.js posts when a notification is clicked while the app is open. */
const openMessage = z.object({ type: z.literal("open"), url: z.string() });

type NotificationClickOpener = (href: string) => boolean;

/** Screens' own ways of opening a clicked notification's address (`useNotificationClicks`). */
const openers = new Set<NotificationClickOpener>();

/**
 * Opens the address of a notification clicked while the app is open the
 * caller's way while it is mounted, e.g. keeping what its screen has open.
 * `open` returns false for an address that isn't its, which opens as a page.
 */
export function useNotificationClicks(open: NotificationClickOpener) {
  useEffect(() => {
    openers.add(open);

    return () => {
      openers.delete(open);
    };
  }, [open]);
}

/**
 * A notification clicked while the app is open: the service worker passes
 * its address here, and the app goes there without reloading the tab, the
 * way a mounted screen opens it (`useNotificationClicks`), else as a page.
 */
export function followNotificationClicks(navigate: (path: string) => void) {
  if (!("serviceWorker" in navigator)) return () => {};

  const onMessage = (event: MessageEvent<unknown>) => {
    const message = openMessage.safeParse(event.data);

    if (!message.success) return;
    const url = new URL(message.data.url, window.location.origin);

    if (url.origin !== window.location.origin) return;
    const href = `${url.pathname}${url.search}${url.hash}`;

    if (![...openers].some((open) => open(href))) navigate(href);
  };

  navigator.serviceWorker.addEventListener("message", onMessage);

  return () =>
    navigator.serviceWorker.removeEventListener("message", onMessage);
}
