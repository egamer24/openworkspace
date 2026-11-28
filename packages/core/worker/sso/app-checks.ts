/**
 * What an SSO app must pass wherever it comes from (the admin API, the
 * deployment's declarations, a backup being restored) that only the Worker
 * can check; the fields themselves are checked by shared/sso-fields.ts.
 */
import { X509Certificate } from "node:crypto";

import { isKnownScope } from "../oidc/scopes";
import { isSupportedSamlRsaKey } from "../saml/credentials";

/** Why an OIDC app's scopes can't be saved: one no installed module defines. */
export function oidcScopesProblem(scopes: readonly string[]) {
  const unknown = scopes.filter((scope) => !isKnownScope(scope));

  return unknown.length ? `Unknown scope ${unknown.join(", ")}` : null;
}

/**
 * A SAML app's service-provider certificate as it is stored (normalized),
 * or why it can't be: unreadable, a key requests can't be signed with, or
 * none while signed requests are required.
 */
export function samlCertificate(input: {
  spSigningCertificate: string | null;
  requireSignedAuthnRequests: boolean;
}) {
  if (!input.spSigningCertificate) {
    return input.requireSignedAuthnRequests
      ? certificateProblem(
          "A service-provider certificate is required for signed AuthnRequest messages"
        )
      : { certificate: null };
  }

  try {
    const certificate = new X509Certificate(input.spSigningCertificate);

    if (isSupportedSamlRsaKey(certificate.publicKey)) {
      return { certificate: certificate.toString() };
    }
  } catch {
    // Not a certificate.
  }

  return certificateProblem("Service-provider certificate is invalid");
}

function certificateProblem(problem: string) {
  return { problem };
}
