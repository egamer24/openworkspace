import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

const origin = "http://example.test";
let adminId = "";

async function sessionIds(userId: string) {
  const { results } = await env.DB.prepare(
    "SELECT id FROM sessions WHERE user_id = ? ORDER BY id"
  )
    .bind(userId)
    .all<{ id: string }>();

  return results.map((row) => row.id);
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);

  const admin = required(
    await env.DB.prepare("SELECT id FROM users").first<{ id: string }>(),
    "the bootstrap creates the administrator"
  );

  adminId = admin.id;
});

describe("session revocation with module statements", () => {
  it("keeps every session when a module's statement fails on revoking them all", async () => {
    const before = await sessionIds(adminId);

    const failed = await hooks.call<{ error?: string }>(
      "revocation.revokeAccessWithFailingModule",
      adminId
    );

    expect(failed.error).toBeDefined();
    expect(before.length).toBeGreaterThan(0);
    expect(await sessionIds(adminId)).toEqual(before);
  });
});
