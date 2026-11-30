import { describe, expect, it } from "bun:test";

import { isCronSchedule } from "../../shared/crons.ts";

describe("a module's cron schedule", () => {
  it.each([
    ["*/5 * * * *", true],
    ["17 * * * *", true],
    ["0 3 * * MON-FRI", true],
    ["*/5  * * * *", false],
    [" */5 * * * *", false],
    ["*/5 * * * * ", false],
    ["*/5\t* * * *", false],
    ["*/5 * * *", false],
    ["0 */5 * * * *", false],
    ["", false],
  ])("%p is %p", (cron, valid) => {
    expect(isCronSchedule(cron)).toBe(valid);
  });
});
