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
    },
  ],
  // Its bucket, for the backup runs' tests.
  backups: {},
});
