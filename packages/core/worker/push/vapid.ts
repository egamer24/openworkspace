import { WebPushError } from "@mmmike/web-push/send";
import { createVapidJwt } from "@mmmike/web-push/vapid";

import { assertPublicUrl } from "../lib/public-url";

/** The server's VAPID identity, as push services and JMAP clients see it. */
export type VapidConfiguration = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

type VapidStatus = {
  configuration: VapidConfiguration | null;
  error: string | null;
};

/** The Web Push settings, as push code reads them. */
export type VapidBindings = Pick<
  Env,
  | "VAPID_PUBLIC_KEY"
  | "VAPID_PRIVATE_KEY"
  | "VAPID_SUBJECT"
  | "IDENTITY_PROVIDER_ORIGIN"
>;

let cached: { source: string; status: Promise<VapidStatus> } | null = null;

export function pushFailureDetails(cause: unknown) {
  if (cause instanceof WebPushError) {
    return {
      name: cause.name,
      message: cause.message,
      statusCode: cause.statusCode,
      retryAfterMs: cause.retryAfterMs,
    };
  }

  return cause instanceof Error
    ? { name: cause.name, message: cause.message }
    : { message: String(cause) };
}

/**
 * The VAPID keys and contact, checked once per isolate by signing a token
 * with them: a bad key or contact (push services take only mailto: or
 * https:) reports an error instead of failing every push.
 */
export function vapidStatus(env: VapidBindings) {
  const publicKey = env.VAPID_PUBLIC_KEY;
  const privateKey = env.VAPID_PRIVATE_KEY;
  // Push services want a contact; the app's own URL is one.
  const subject = env.VAPID_SUBJECT ?? env.IDENTITY_PROVIDER_ORIGIN;

  if (!publicKey || !privateKey || !subject) {
    return Promise.resolve({
      configuration: null,
      error: null,
    } satisfies VapidStatus);
  }

  const source = `${publicKey}\0${privateKey}\0${subject}`;

  if (cached?.source === source) return cached.status;

  const configuration = { publicKey, privateKey, subject };

  const status = createVapidJwt({
    audience: "https://push.invalid",
    expiration: 60,
    ...configuration,
  })
    .then(() => ({ configuration, error: null }))
    .catch((cause: unknown) => {
      console.error(
        "Invalid Web Push configuration",
        pushFailureDetails(cause)
      );

      return {
        configuration: null,
        error: "Web Push server configuration is invalid.",
      };
    });

  cached = { source, status };

  return status;
}

/** The server's VAPID identity, or null when push is not configured. */
export async function vapidConfiguration(env: VapidBindings) {
  return (await vapidStatus(env)).configuration;
}

/**
 * The one rule for where the Worker POSTs pushes, the app's Web Push and a
 * module's own (JMAP's) alike. Push goes to whatever push service the
 * subscriber uses, so any public HTTPS host is accepted (a self-hosted
 * Mozilla autopush included); what is refused is any host `assertPublicUrl`
 * refuses. Checked when it is registered and again before each delivery.
 */
export function isPublicPushEndpoint(endpoint: string) {
  try {
    return assertPublicUrl(endpoint).protocol === "https:";
  } catch {
    return false;
  }
}
