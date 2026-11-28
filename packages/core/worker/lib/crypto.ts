export function bytesToBase64Url(bytes: Uint8Array) {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

export function base64UrlToBytes(value: string) {
  return Uint8Array.fromBase64(value, { alphabet: "base64url" });
}

export function randomToken(byteLength = 32) {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

export async function hashToken(value: string) {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);

  return bytesToBase64Url(new Uint8Array(digest));
}
