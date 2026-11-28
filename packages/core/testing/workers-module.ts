import { mock } from "bun:test";

/**
 * Preloaded by a package's unit and stack suites: Bun has no
 * `cloudflare:workers`, which Worker code the test process imports (pure
 * helpers, schemas) may load. `waitUntil` here just lets the work run.
 */
mock.module("cloudflare:workers", () => ({
  waitUntil: (promise: Promise<unknown>) => void promise,
}));
