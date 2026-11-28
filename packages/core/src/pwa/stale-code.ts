/** When this tab last reloaded because its code was missing (ms since the epoch). */
const RELOADED_AT = "openworkspace:stale-code-reloaded-at";

/**
 * How long after such a reload code that still fails to load is left to the
 * error screen instead of reloading again: the reloaded page fetches its
 * first screen's code well within it, so a chunk that is really gone can't
 * reload the tab over and over.
 */
const RELOAD_GUARD_MS = 30_000;

function reloadedRecently() {
  try {
    const reloadedAt = Number(sessionStorage.getItem(RELOADED_AT));

    return Date.now() - reloadedAt < RELOAD_GUARD_MS;
  } catch {
    // Without storage the reload can't be guarded: leave it to the error screen.
    return true;
  }
}

/**
 * Reloads the page once when lazily loaded code fails to load. A deploy
 * replaces the hashed chunks the open tab's code refers to; a reload gets
 * the new version's. Vite reports a failed dynamic import (and the CSS it
 * needs) with `vite:preloadError`; the import still rejects, so the root
 * error boundary shows the failure until the reload replaces the page, and
 * keeps showing it when the code is still missing after the reload.
 */
export function reloadOnStaleCode() {
  window.addEventListener("vite:preloadError", () => {
    if (reloadedRecently()) return;

    try {
      sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    } catch {
      return;
    }

    window.location.reload();
  });
}

/** Messages of a failed dynamic import in Chromium, Firefox and Safari, and of Vite's CSS preload. */
const staleCodeMessage =
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/u;

/** Whether `error` is code the page could not load, as after a deploy removed it. */
export function isStaleCodeError(error: Error) {
  return staleCodeMessage.test(error.message);
}
