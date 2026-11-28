import type { Context, ErrorHandler } from "hono";

import type { Database } from "../db/client";
import type { AppEnv } from "../env";
import { apiError } from "../lib/http";
import { OidcError } from "../oidc/errors";
import { SamlError } from "../saml/errors";
import { AuthRequestError } from "./errors";
import { completeOidcLogin } from "./oidc-login";
import { completeSamlLogin } from "./saml-login";
import { establishSession } from "./session";

/**
 * The sign-in routes' `onError`: a ceremony that failed on the request's
 * side; anything else is thrown on to the app's handler.
 */
export const signInError: ErrorHandler<AppEnv> = (error, c) => {
  if (error instanceof AuthRequestError) {
    return apiError(c, error.status, error.code, error.message);
  }

  if (
    (error instanceof OidcError || error instanceof SamlError) &&
    error.status < 500
  ) {
    return apiError(c, 400, "WEBAUTHN_FAILED", error.message);
  }

  throw error;
};

/**
 * The one way a person who proved who they are is signed in: back to the
 * app whose OIDC or SAML sign-in they came from, or into the workspace.
 */
export async function completeSignIn(
  db: Database,
  c: Context<AppEnv>,
  userId: string,
  from: { oidcRequestId?: string | null; samlRequestId?: string | null }
) {
  if (from.oidcRequestId) {
    return completeOidcLogin(db, c, userId, from.oidcRequestId);
  }

  if (from.samlRequestId) {
    return completeSamlLogin(db, c, userId, from.samlRequestId);
  }

  await establishSession(db, c, userId);

  return { redirectTo: null };
}
