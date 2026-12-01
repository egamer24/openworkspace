import { z } from "zod";

import type { SharedContent } from "../modules";

// Where sw.js keeps what the share sheet posted to /share: keep in step.
const SHARE_CACHE = "open-workspace-share";
const SHARE_ENTRY = "/share/pending";

/** Shared content older than this is dropped unread. */
const SHARE_MAX_AGE_MS = 30 * 60_000;

/** A text field of the share, left out when it is empty or a file. */
const sharedText = z.string().trim().min(1).optional().catch(undefined);

/**
 * What the service worker kept from the last share, or null when there is
 * none (or it is stale, which is dropped).
 */
export async function readSharedContent() {
  if (!("caches" in window)) return null;
  const cache = await caches.open(SHARE_CACHE);
  const response = await cache.match(SHARE_ENTRY);

  if (!response) return null;
  const sharedAt = Number(response.headers.get("x-shared-at"));

  if (!(Date.now() - sharedAt < SHARE_MAX_AGE_MS)) {
    await forgetSharedContent();

    return null;
  }

  const form = await response.formData();

  const shared = {
    title: sharedText.parse(form.get("title") ?? undefined),
    text: sharedText.parse(form.get("text") ?? undefined),
    url: sharedText.parse(form.get("url") ?? undefined),
    files: form
      .getAll("files")
      // A form without files still posts an empty, unnamed one.
      .filter(
        (file): file is File =>
          file instanceof File && (file.name !== "" || file.size > 0)
      ),
  } satisfies SharedContent;

  return shared;
}

/** Drops what was shared, once a target took it. */
export async function forgetSharedContent() {
  if ("caches" in window) await caches.delete(SHARE_CACHE);
}
