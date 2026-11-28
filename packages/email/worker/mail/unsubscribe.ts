import { organizationalDomain } from "./org-domain";

export const ONE_CLICK_TIMEOUT_MS = 10_000;
const USER_AGENT = "OpenWorkspace-Unsubscribe/1.0";

export type OneClickFetcher = (request: Request) => Promise<Response>;

export type OneClickResult =
  | { ok: true; status: number; redirected: boolean }
  | { ok: false; status: number | null; detail: string };

/** A List-Id compared without angle brackets or case. */
function normalizeListId(value: string | null | undefined) {
  return (
    (value ?? "")
      .trim()
      .toLocaleLowerCase()
      .replace(/^.*<([^>]*)>.*$/u, "$1")
      .trim() || null
  );
}

/** One unsubscribe record per list: its List-Id, else the sender's organizational domain. */
export function unsubscribeListKey(input: {
  listId: string | null;
  fromAddress: string | null;
}) {
  const listId = normalizeListId(input.listId);

  if (listId) return `list:${listId}`;
  const domain = organizationalDomain(input.fromAddress);

  return domain ? `domain:${domain}` : null;
}

function isOneClickUrl(value: string) {
  try {
    const url = new URL(value);

    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * RFC 8058 one-click: a single POST with the fixed form body. No cookies or
 * credentials, no redirects followed, never a GET, bounded by a timeout.
 * A 3xx violates the RFC but usually means the request was processed.
 */
export async function postOneClick(
  url: string,
  fetcher: OneClickFetcher = (request) => fetch(request),
  timeoutMs = ONE_CLICK_TIMEOUT_MS
) {
  if (!isOneClickUrl(url)) {
    return {
      ok: false,
      status: null,
      detail: "The unsubscribe address is not HTTPS",
    } satisfies OneClickResult;
  }

  const request = new Request(url, {
    method: "POST",
    body: "List-Unsubscribe=One-Click",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": USER_AGENT,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });

  try {
    const response = await fetcher(request);
    // Nothing in the body is used; release it promptly.
    await response.body?.cancel().catch(() => undefined);

    if (response.status >= 200 && response.status < 300) {
      return {
        ok: true,
        status: response.status,
        redirected: false,
      } satisfies OneClickResult;
    }

    if (response.status >= 300 && response.status < 400) {
      return {
        ok: true,
        status: response.status,
        redirected: true,
      } satisfies OneClickResult;
    }

    return {
      ok: false,
      status: response.status,
      detail: `The sender's server answered ${response.status}`,
    } satisfies OneClickResult;
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");

    return {
      ok: false,
      status: null,
      detail: timedOut
        ? "The sender's server did not answer in time"
        : "Could not reach the sender's server",
    } satisfies OneClickResult;
  }
}

/**
 * The recipient of a `mailto:` unsubscribe URI. Its subject, body and other
 * header fields are the sender's words and are never sent: the request goes
 * from the person's own address, so it says only "unsubscribe".
 */
export function mailtoUnsubscribeAddress(uri: string) {
  let url: URL;

  try {
    url = new URL(uri);
  } catch {
    return null;
  }

  if (url.protocol !== "mailto:") return null;
  let to: string;

  try {
    to = decodeURIComponent(url.pathname).trim();
  } catch {
    return null;
  }

  if (!/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/u.test(to) || to.length > 254) {
    return null;
  }

  return to;
}

export function oneClickHost(url: string | null) {
  if (!url) return null;

  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
