import path from "node:path";

import { testWorkspaceStack } from "../../testing/harness.ts";

/**
 * Core with only the scope probe (scope-probe.ts), wrapped by
 * test/stack/worker.ts.
 */
export const { stack, stackName } = testWorkspaceStack({
  stack: "OpenWorkspaceCoreTest",
  wrap: { entry: path.join(import.meta.dirname, "worker.ts") },
  modules: [
    {
      name: "probe",
      server: { entry: path.join(import.meta.dirname, "scope-probe.ts") },
      // Its own schedule besides core's hourly one, for module-crons.test.ts.
      crons: ["*/5 * * * *"],
      // Its protected resource, for protected-resources.test.ts.
      routes: ["/probe"],
    },
  ],
  // Its bucket, for the backup runs' tests.
  backups: {},
});
