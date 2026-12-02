export const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 60 * 1000;
export const ID_TOKEN_TTL_SECONDS = 5 * 60;
export const ACCESS_TOKEN_TTL_MS = 10 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long after a refresh token is rotated it may still be used again
 * without counting as theft: a refresh retried after a timeout, or sent by
 * several requests at once, gets a pair of its own instead of signing the
 * app out. The pairs live side by side; one nobody uses just expires.
 */
export const REFRESH_REUSE_GRACE_MS = 30 * 1000;

export const MAX_GROUP_CLAIMS = 100;
export const MAX_SCOPE_COUNT = 32;

/** The issuer's endpoints, relative to its origin (oidc/routes.ts mounts them). */
export const OIDC_ISSUER_PATHS = {
  discovery: "/.well-known/openid-configuration",
  authorization: "/oauth/authorize",
  token: "/oauth/token",
  userinfo: "/oauth/userinfo",
  revocation: "/oauth/revoke",
  registration: "/oauth/register",
  logout: "/oauth/logout",
  jwks: "/.well-known/jwks.json",
} as const;
