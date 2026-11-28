import {
  bytesToBase64Url,
  normalizeEmail,
  normalizeMailboxAddress,
} from "@open-workspace/core/module";

export async function inboundMessageDigest(raw: ArrayBuffer) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
}

export async function inboundDeliveryId(input: {
  mailboxId: string;
  envelopeFrom: string;
  envelopeTo: string;
  rawDigest: Uint8Array;
}) {
  const prefix = new TextEncoder().encode(
    [
      input.mailboxId,
      normalizeEmail(input.envelopeFrom),
      normalizeMailboxAddress(input.envelopeTo),
      "",
    ].join("\0")
  );

  const { rawDigest } = input;
  const digestInput = new Uint8Array(prefix.byteLength + rawDigest.byteLength);
  digestInput.set(prefix);
  digestInput.set(rawDigest, prefix.byteLength);
  const digest = await crypto.subtle.digest("SHA-256", digestInput);

  return `in_${bytesToBase64Url(new Uint8Array(digest))}`;
}
