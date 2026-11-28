import type { Context } from "hono";
import { setMetric } from "hono/timing";

import type { AppEnv } from "../env";

/**
 * Measures `work` as one `Server-Timing` entry (`name`, e.g. `d1` or `do`,
 * described by `desc`) of an /api request, which `timing()` collects.
 * Recorded with `setMetric` rather than `wrapTime`: its timers are keyed
 * by name, so two waits of one kind at once (parallel D1 reads, a body per
 * message) would overwrite each other. Outside /api (in-process calls) it
 * just runs `work`.
 */
export async function timed<T>(
  c: Context<AppEnv>,
  name: string,
  desc: string,
  work: () => Promise<T>
) {
  if (!c.get("metric")) return work();
  const start = performance.now();

  try {
    return await work();
  } finally {
    setMetric(c, name, performance.now() - start, desc);
  }
}
