import { expect } from "bun:test";

import { z } from "zod";

import { hooks, worker } from "../../testing/client.ts";

const outcome = z.object({
  status: z.enum(["applied", "partial", "waiting"]),
  problems: z.array(z.string()),
});

const answer = z.object({
  teams: outcome,
  apps: outcome,
  webhooks: outcome,
});

/**
 * What a deploy does once the Worker is live (alchemy/declarations.ts):
 * asks it, with the deploy's key, to apply what alchemy.run.ts declares.
 */
export async function applyDeclarations() {
  const key = await hooks.call<string>("sso.deployKey");

  const response = await worker.fetch(
    new Request("http://example.test/api/deploy/declarations", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
    })
  );

  const text = await response.text();

  expect(response.status, text).toBe(200);

  return answer.parse(JSON.parse(text));
}
