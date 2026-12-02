import type { JsonValue } from "../lib/json";
import { assertPublicUrl } from "../lib/public-url";

/** The shortest webhook subscription the server grants. */
export const MIN_SUBSCRIPTION_TTL_MS = 60 * 1000;

/** A subscription's lifetime when the client suggests none. */
const DEFAULT_SUBSCRIPTION_TTL_MS = 60 * 60 * 1000;

/** The longest: a subscription is refreshed at least daily. */
export const MAX_SUBSCRIPTION_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Where a webhook subscription may deliver: an https URL on a public host,
 * without credentials or a fragment, as one spelling. Null for any other.
 */
export function callbackUrl(value: string) {
  if (value.length > 2048) return null;

  let url: URL;

  try {
    url = assertPublicUrl(value);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" || url.hash) return null;

  return url.toString();
}

/**
 * Whether `secret` is a Standard Webhooks secret the client generated:
 * `whsec_` and the base64 of 24 to 64 random bytes.
 */
export function isWebhookSecret(secret: string) {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/u.exec(secret)?.[1];

  if (!encoded) return false;

  try {
    const bytes = Uint8Array.fromBase64(encoded);

    return bytes.length >= 24 && bytes.length <= 64;
  } catch {
    return false;
  }
}

/**
 * How long a subscription lives: the client's suggestion within a minute
 * and a day. No expiry (`null`) is never granted; it gets the day.
 */
export function grantedTtlMs(suggested: number | null | undefined) {
  if (suggested === undefined) return DEFAULT_SUBSCRIPTION_TTL_MS;

  if (suggested === null) return MAX_SUBSCRIPTION_TTL_MS;

  return Math.min(
    MAX_SUBSCRIPTION_TTL_MS,
    Math.max(MIN_SUBSCRIPTION_TTL_MS, suggested)
  );
}

/** `value` as JSON with object keys sorted: equal arguments, one spelling. */
export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }

  if (value instanceof Object) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) => `${JSON.stringify(key)}:${canonicalJson(value[key] ?? null)}`
      )
      .join(",")}}`;
  }

  return JSON.stringify(value);
}
