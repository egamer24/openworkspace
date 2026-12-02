import type { OidcClientRegistration } from "../../shared/oidc";
import type { SessionUser } from "../env";
import { coveredScopes, scopeInfo } from "./scopes";
import type { OidcGrant } from "./service";

function hostOf(uri: string) {
  try {
    return new URL(uri).host;
  } catch {
    return null;
  }
}

/** A web address's host; an app's own scheme has none worth showing alone. */
function webHostname(uri: string) {
  try {
    const url = new URL(uri);

    return url.protocol === "https:" || url.protocol === "http:"
      ? url.hostname
      : null;
  } catch {
    return null;
  }
}

/**
 * What the consent screen shows for a pending authorization: who is asking,
 * where it will send the person back, and each scope in plain language.
 * Scopes the person may not grant (their role does not cover them) are
 * listed apart; approving leaves them out.
 *
 * The person chooses which of the others to allow. Each starts as they
 * answered this app before; one it never asked for is `isNew`, and starts
 * allowed unless it is an administration scope. `openid` is not a choice.
 */
export function consentView(
  request: {
    id: string;
    clientId: string;
    clientName: string;
    clientRegistration: OidcClientRegistration;
    redirectUri: string;
    scopes: string[];
    expiresAt: Date;
  },
  user: Pick<SessionUser, "role" | "permissions">,
  grant: OidcGrant | null
) {
  const available = coveredScopes(user, request.scopes);

  // A metadata-document client is its URL; that host vouches for the app.
  const clientHost =
    request.clientRegistration === "metadata_document"
      ? hostOf(request.clientId)
      : null;

  const redirectHostname = webHostname(request.redirectUri);

  return {
    id: request.id,
    clientName: request.clientName,
    clientRegistration: request.clientRegistration,
    clientHost,
    // An app's own scheme (app.immich:///oauth-callback) shows in full.
    redirectHost: redirectHostname
      ? (hostOf(request.redirectUri) ?? request.redirectUri)
      : request.redirectUri,
    /** The app sends people back somewhere other than the host that publishes it. */
    redirectElsewhere:
      clientHost !== null &&
      redirectHostname !== new URL(request.clientId).hostname,
    scopes: scopeInfo(available).map((scope) => {
      const answered =
        grant?.scopes.includes(scope.id) ||
        grant?.declinedScopes.includes(scope.id);

      return {
        ...scope,
        required: scope.id === "openid",
        allowed:
          scope.id === "openid" ||
          (answered
            ? Boolean(grant?.scopes.includes(scope.id))
            : scope.group !== "administration"),
        isNew: grant !== null && !answered,
      };
    }),
    unavailableScopes: scopeInfo(
      request.scopes.filter((scope) => !available.includes(scope))
    ),
    expiresAt: request.expiresAt,
  };
}
