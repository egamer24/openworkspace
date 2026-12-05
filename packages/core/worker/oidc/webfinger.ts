import type { Context } from "hono";

import { workspaceConfig } from "../config";
import { workspaceDomains } from "../config/domains";
import type { AppEnv } from "../env";
import { oidcIssuer } from "./keys";

/** OpenID Connect Discovery 1.0 §2: the link relation naming the issuer. */
const ISSUER_REL = "http://openid.net/specs/connect/1.0/issuer";

/**
 * WebFinger (RFC 7033) on the workspace's domains, where `webfinger` is on:
 * an app given someone's address (Tailscale) asks the address's domain who
 * signs them in, and gets the OIDC issuer. Every address on a workspace
 * domain gets the same answer, whether or not it exists, so nothing can be
 * learned of who works here.
 */
export function webfinger(c: Context<AppEnv>) {
  if (!workspaceConfig().webfinger) return c.notFound();

  const resource = c.req.query("resource");

  if (!resource) {
    return c.json({ error: "resource is required" }, 400);
  }

  const domain = /^acct:[^@\s]+@([^@\s]+)$/iu.exec(resource)?.[1];

  if (!domain || !workspaceDomains().includes(domain.toLowerCase())) {
    return c.notFound();
  }

  // §4.3: with `rel`, only the links of those relations.
  const rels = c.req.queries("rel");
  const wanted = !rels?.length || rels.includes(ISSUER_REL);

  c.header("access-control-allow-origin", "*");
  c.header("cache-control", "public, max-age=300");
  c.header("content-type", "application/jrd+json");

  return c.body(
    JSON.stringify({
      subject: resource,
      links: wanted ? [{ rel: ISSUER_REL, href: oidcIssuer(c.env) }] : [],
    })
  );
}
