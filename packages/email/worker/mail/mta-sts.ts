import type { AppEnv } from "@open-workspace/core/module";
import { Hono } from "hono";

/** Cloudflare's MTA-STS policy for Email Routing: enforce, its MX hosts. */
const EMAIL_ROUTING_POLICY =
  "https://mta-sts.mx.cloudflare.net/.well-known/mta-sts.txt";

/**
 * The MTA-STS policy (RFC 8461) at `mta-sts.<domain>`, which `Email({
 * mtaSts })` attaches to the Worker: Cloudflare's for Email Routing, which
 * a domain's `_mta-sts` record names, so the two always match.
 */
export const mtaStsRoutes = new Hono<AppEnv>().get(
  "/.well-known/mta-sts.txt",
  async (c) => {
    if (!new URL(c.req.url).hostname.startsWith("mta-sts.")) {
      return c.notFound();
    }

    const policy = await fetch(EMAIL_ROUTING_POLICY, {
      cf: { cacheTtl: 3600, cacheEverything: true },
    });

    // Senders keep the policy they have until they get a new one.
    if (!policy.ok) return c.text("The policy is unavailable", 502);

    return c.body(await policy.text(), 200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    });
  }
);
