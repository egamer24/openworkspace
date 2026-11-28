import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

let adminId = "";

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request("http://example.test/api/auth/mock/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminId = required(
    await env.DB.prepare("SELECT id FROM users LIMIT 1").first<{
      id: string;
    }>(),
    "the administrator exists"
  ).id;
});

describe("a webhook delivery", () => {
  it("is retried after an attempt that failed before it claimed the delivery", async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO webhook_endpoints (id, name, url, events, signing_secret, created_by_user_id)
         VALUES ('whk_pending', 'Pending', 'https://hooks.example.test/pending', '["webhook.test"]', 'secret', ?)`
      ).bind(adminId),
      // Attempt 1 claimed it and failed; attempt 2 failed before its claim.
      env.DB.prepare(
        `INSERT INTO webhook_deliveries (id, webhook_id, event_id, event_type, source, attempts)
         VALUES ('whd_pending', 'whk_pending', 'evt_pending', 'webhook.test', '{"kind":"data","data":{}}', 1)`
      ),
    ]);

    expect(await hooks.call("webhooks.recordFailure", "whd_pending", 2)).toBe(
      false
    );
    expect(
      await env.DB.prepare(
        "SELECT status, attempts FROM webhook_deliveries WHERE id = 'whd_pending'"
      ).first()
    ).toEqual({ status: "pending", attempts: 2 });
  });
});

describe("a webhook event", () => {
  it("is queued for more endpoints than one queue batch takes", async () => {
    const endpoints = Array.from({ length: 101 }, (_, index) => `whk_${index}`);

    await env.DB.batch(
      endpoints.map((id) =>
        env.DB.prepare(
          `INSERT INTO webhook_endpoints (id, name, url, events, signing_secret, created_by_user_id)
           VALUES (?, ?, 'https://hooks.example.test/many', '["user.updated"]', 'secret', ?)`
        ).bind(id, id, adminId)
      )
    );

    const result = await hooks.queue("webhooks", [
      {
        body: {
          type: "dispatch",
          eventId: "evt_many",
          eventType: "user.updated",
          occurredAt: Date.now(),
          source: { kind: "data", data: {} },
        },
      },
    ]);

    expect(result.outcomes).toEqual([{ ack: true, retry: false }]);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM webhook_deliveries WHERE event_id = 'evt_many'"
      ).first()
    ).toEqual({ n: 101 });
  });
});

describe("a backup run", () => {
  it("starts once when two starts race", async () => {
    const started = await hooks.call<(string | null)[]>(
      "backups.startTogether",
      [Date.UTC(2026, 2, 3, 4, 17), Date.UTC(2026, 2, 3, 4, 17, 0, 5)]
    );

    expect(started.filter(Boolean)).toHaveLength(1);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS running FROM backup_runs WHERE status = 'running'"
      ).first()
    ).toEqual({ running: 1 });
  });
});
