import { assertProxyableRemoteUrl } from "./remote-proxy";

/**
 * The one rule for where the Worker POSTs pushes, the app's Web Push and
 * JMAP's alike. Push goes to whatever push service the subscriber uses, so
 * any public HTTPS host is accepted (a self-hosted Mozilla autopush
 * included). What is refused is what the image proxy refuses: credentials
 * in the URL, localhost, private and internal addresses, and internal-only
 * names. Checked when it is registered and again before each delivery.
 */
export function isPublicPushEndpoint(endpoint: string) {
  try {
    return assertProxyableRemoteUrl(endpoint).protocol === "https:";
  } catch {
    return false;
  }
}
