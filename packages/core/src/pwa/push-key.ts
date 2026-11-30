/**
 * Whether a browser push subscription was made with the server's current
 * VAPID public key. A subscription made with another key (the keys change
 * when a stage is recreated) still looks active, but the push service
 * rejects every message the server signs with its new key.
 */
export function pushKeyMatches(
  subscriptionKey: ArrayBuffer | null,
  serverKey: Uint8Array
) {
  if (!subscriptionKey) return false;
  const bytes = new Uint8Array(subscriptionKey);

  return (
    bytes.length === serverKey.length &&
    bytes.every((byte, index) => byte === serverKey[index])
  );
}
