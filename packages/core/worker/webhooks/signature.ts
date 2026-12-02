/**
 * Standard Webhooks (standardwebhooks.com): HMAC-SHA256 with the secret's
 * base64 bytes over `id.timestamp.body`, sent as `v1,<base64>`.
 */
export async function standardWebhookSignature(
  secret: string,
  id: string,
  timestamp: string,
  body: string
) {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.fromBase64(secret.replace(/^whsec_/u, "")),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${id}.${timestamp}.${body}`)
  );

  return `v1,${new Uint8Array(signature).toBase64()}`;
}
