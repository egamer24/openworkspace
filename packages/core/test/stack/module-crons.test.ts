import { describe, expect, it } from "bun:test";

import { CORE_CRON } from "../../shared/crons.ts";
import { hooks, useFreshWorkspace } from "../../testing/client.ts";

useFreshWorkspace();

// The probe module (scope-probe.ts) asks for "*/5 * * * *" of its own.
describe("a module's scheduled", () => {
  it("runs for core's hourly cron and its own schedule, not another's", async () => {
    await hooks.call("modules.probeSchedules");

    await hooks.scheduled({ cron: "*/5 * * * *" });
    await hooks.scheduled({ cron: "0 3 * * *" });
    await hooks.scheduled({ cron: CORE_CRON });

    expect(await hooks.call("modules.probeSchedules")).toEqual([
      "*/5 * * * *",
      CORE_CRON,
    ]);
  });
});
