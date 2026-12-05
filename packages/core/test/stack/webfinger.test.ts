import { afterEach, describe, expect, it } from "bun:test";

import { z } from "zod";

import { hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

const ISSUER_REL = "http://openid.net/specs/connect/1.0/issuer";

const ask = (query: string) =>
  worker.fetch(
    new Request(`http://example.test/.well-known/webfinger?${query}`)
  );

/** A workspace domain other than the first, as testing/harness.ts lists them. */
const DOMAIN = "secondary.test";

describe("WebFinger", () => {
  afterEach(() => hooks.call("webfinger", false));

  it("is not there unless alchemy.run.ts turns it on", async () => {
    const response = await ask(
      `resource=${encodeURIComponent(`acct:anyone@${DOMAIN}`)}`
    );

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("names the OIDC issuer for any address on a workspace domain, and nothing for others", async () => {
    await hooks.call("webfinger", true);

    const resource = `acct:no-such-person@${DOMAIN.toUpperCase()}`;

    const response = await ask(
      `resource=${encodeURIComponent(resource)}&rel=${encodeURIComponent(ISSUER_REL)}`
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/jrd+json");

    const answer = z
      .object({
        subject: z.string(),
        links: z.array(z.object({ rel: z.string(), href: z.string() })),
      })
      .parse(await response.json());

    expect(answer.subject).toBe(resource);
    expect(answer.links).toHaveLength(1);
    expect(answer.links[0]?.rel).toBe(ISSUER_REL);
    expect(new URL(answer.links[0]?.href ?? "").pathname).toBe("/");

    // Another relation asked for: no links.
    const other = await ask(
      `resource=${encodeURIComponent(resource)}&rel=http%3A%2F%2Fwebfinger.net%2Frel%2Favatar`
    );

    expect(await other.json()).toEqual({ subject: resource, links: [] });

    for (const query of [
      `resource=${encodeURIComponent("acct:someone@elsewhere.example")}`,
      `resource=${encodeURIComponent("https://example.test/someone")}`,
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
      const refused = await ask(query);

      expect(refused.status).toBe(404);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await refused.body?.cancel();
    }

    const missing = await ask("");

    expect(missing.status).toBe(400);
    await missing.body?.cancel();
  });
});
