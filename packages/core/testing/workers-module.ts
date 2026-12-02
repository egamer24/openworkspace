import { mock } from "bun:test";

/**
 * Preloaded by a package's unit and stack suites: Bun has no
 * `cloudflare:workers`, which Worker code the test process imports (pure
 * helpers, schemas) may load. `waitUntil` here just lets the work run, and
 * `DurableObject` is only there to be extended by a class nothing runs,
 * and `env` to be imported by code nothing calls.
 */
mock.module("cloudflare:workers", () => ({
  waitUntil: (promise: Promise<unknown>) => void promise,
  DurableObject: Object,
  env: {},
}));
