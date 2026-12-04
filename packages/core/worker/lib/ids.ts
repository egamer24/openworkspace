import { normalizeExternalEmailAddress } from "../../shared/email-address";

export function createId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
}

/**
 * Preserve the RFC local part used for transport while canonicalizing the
 * case-insensitive domain. Provider-specific local-part rules do not belong
 * here because they can change the destination of an external message.
 */
export function normalizeEmail(value: string) {
  return normalizeExternalEmailAddress(value);
}

/**
 * An address on the workspace's domains (a sign-in, a module's address),
 * one case-insensitive namespace: lowercase. Keep this policy separate from
 * external transport normalization.
 */
export function normalizeAddress(value: string) {
  return normalizeEmail(value).toLocaleLowerCase("en-US");
}

export function emailDomain(value: string) {
  return normalizeEmail(value).split("@").at(-1) ?? "";
}

export function addressParts(value: string) {
  const normalized = normalizeAddress(value);
  const separator = normalized.lastIndexOf("@");

  return {
    localPart: normalized.slice(0, separator),
    domain: normalized.slice(separator + 1),
  };
}
