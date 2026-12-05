/**
 * The session cookie: host-only, Secure, for the whole site. The __Host-
 * prefix makes browsers refuse it unless it is all three, so a sibling
 * subdomain or a plain-HTTP page cannot plant or widen it.
 */
export const SESSION_COOKIE = "__Host-op_session";

/**
 * Local development over plain HTTP (alchemy dev, the stack tests), where a
 * Secure cookie may not be stored and so no __Host- one either.
 */
export const DEV_SESSION_COOKIE = "op_session_dev";

/**
 * The short-lived cookie a device-bound session (DBSC, worker/auth/dbsc.ts)
 * needs besides the session cookie; the browser renews it by signing with a
 * key that never leaves the device.
 */
export const BOUND_COOKIE = "__Host-op_bound";
export const DEV_BOUND_COOKIE = "op_bound_dev";

/** How long a device-bound session's short cookie lasts before the browser renews it. */
export const BOUND_COOKIE_TTL_MS = 10 * 60 * 1000;
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RECOVERY_TTL_MS = 60 * 60 * 1000;

/** How long a session lasts since it was last renewed. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
