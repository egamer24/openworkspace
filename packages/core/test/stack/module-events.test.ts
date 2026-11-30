import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { hooks, useFreshWorkspace } from "../../testing/client.ts";

useFreshWorkspace();

const dispatch = {
  type: "dispatch",
  eventId: "evt_listened",
  eventType: "user.updated",
  occurredAt: Date.UTC(2026, 10, 30),
  source: { kind: "data", data: { user: { id: "usr_ada" } } },
};

const moduleJob = {
  type: "module",
  module: "listener",
  eventId: "evt_listened",
  eventType: "user.updated",
  occurredAt: Date.UTC(2026, 10, 30),
  source: { kind: "data", data: { user: { id: "usr_ada" } } },
};

describe("a module's event handler", () => {
  beforeAll(() => hooks.call("modules.listenToEvents", 0));
  afterAll(() => hooks.call("modules.listenToEvents", null));

  it("is queued once per event, not for a test delivery", async () => {
    expect(await hooks.call("modules.dispatch", dispatch)).toEqual({
      acked: [true],
      sent: [moduleJob],
    });

    expect(
      await hooks.call("modules.dispatch", {
        ...dispatch,
        eventType: "webhook.test",
        endpointId: "whk_none",
      })
    ).toEqual({ acked: [true], sent: [] });
  });

  it("gets the event with its webhook payload", async () => {
    const { outcomes } = await hooks.queue("webhooks", [{ body: moduleJob }]);

    expect(outcomes).toEqual([{ ack: true, retry: false }]);
    expect(await hooks.call("modules.handledEvents")).toEqual([
      { id: "evt_listened", type: "user.updated", userId: "usr_ada" },
    ]);
  });

  it("is retried when it fails, until its last attempt", async () => {
    await hooks.call("modules.listenToEvents", 2);

    const first = await hooks.queue("webhooks", [{ body: moduleJob }]);

    const last = await hooks.queue("webhooks", [
      { body: moduleJob, attempts: 5 },
    ]);

    expect([first.outcomes, last.outcomes]).toEqual([
      [{ ack: false, retry: true, retryDelaySeconds: 10 }],
      [{ ack: true, retry: false }],
    ]);
    expect(await hooks.call("modules.handledEvents")).toEqual([]);
  });
});
