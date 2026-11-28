import { setTimeout as delay } from "node:timers/promises";

import type { Fetch } from "../oauth.ts";

function retryDelay(headers: Headers, attempt: number) {
  const after = headers.get("retry-after")?.trim();

  if (after) {
    const ms = /^\d+$/u.test(after)
      ? Number(after) * 1000
      : Date.parse(after) - Date.now();

    if (!Number.isNaN(ms)) return Math.max(0, ms);
  }

  // Okta gives the end of its quota window in Unix seconds.
  const reset = headers.get("x-rate-limit-reset")?.trim();

  if (reset && /^\d+$/u.test(reset)) {
    return Math.max(0, Number(reset) * 1000 - Date.now());
  }

  return 500 * 2 ** attempt;
}

/** Repeat just the throttled GET, keeping the provider's page token and headers. */
export async function readDirectoryPage(
  fetchImpl: Fetch,
  url: string,
  init: RequestInit,
  retryForbidden?: (response: Response) => Promise<boolean>
) {
  for (let attempt = 0; ; attempt++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- wait for this attempt before deciding to retry
    const response = await fetchImpl(url, init);

    if (attempt === 3) return response;

    if (response.status !== 429) {
      if (response.status !== 403 || !retryForbidden) return response;

      // oxlint-disable-next-line eslint/no-await-in-loop -- the provider distinguishes quotas from denied access in the body
      if (!(await retryForbidden(response))) return response;
    }

    const waitMs = retryDelay(response.headers, attempt);

    // Leave longer limits to the caller instead of retrying before the provider allows it.
    if (waitMs > 60_000) return response;
    // oxlint-disable-next-line eslint/no-await-in-loop -- release this response before the next GET
    await response.body?.cancel();
    // oxlint-disable-next-line eslint/no-await-in-loop -- respect the provider's retry window
    await delay(waitMs);
  }
}
