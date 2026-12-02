#!/usr/bin/env bun
/**
 * Plans a real deployment with this checkout's packages, before a release:
 *
 *   bun scripts/plan-deployment.ts <deployment project> [--stage production]
 *
 * The stack tests and `alchemy dev` never deploy to Cloudflare, so what only
 * a deploy builds (a module's minted tokens, its resources) is checked only
 * here. It packs core and email, installs them with the Alchemy and Effect
 * versions core needs into a copy of the project, and runs `alchemy plan`
 * there: nothing is deployed, and the project itself is left as it is.
 */
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import coreManifest from "../packages/core/package.json" with { type: "json" };

const root = path.join(import.meta.dirname, "..");
const [project, ...flags] = process.argv.slice(2);
const stageFlag = flags.indexOf("--stage");
const stage = stageFlag === -1 ? "production" : flags[stageFlag + 1];

if (!project || !stage) {
  console.error(
    "Usage: bun scripts/plan-deployment.ts <deployment project> [--stage production]"
  );
  process.exit(1);
}

function run(command: string[], cwd: string) {
  const env = { ...process.env };
  // Alchemy takes these for a non-interactive shell and won't plan.
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;

  const result = Bun.spawnSync(command, {
    cwd,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });

  if (!result.success) throw new Error(`${command.join(" ")} failed`);
}

const work = mkdtempSync(path.join(tmpdir(), "openworkspace-plan-"));

try {
  const packs = path.join(work, "packs");
  const copy = path.join(work, "project");

  for (const name of ["core", "email"]) {
    run(
      ["bun", "pm", "pack", "--destination", packs, "--quiet"],
      path.join(root, "packages", name)
    );
  }

  cpSync(path.resolve(project), copy, {
    recursive: true,
    filter: (source) => path.basename(source) !== "node_modules",
  });

  const peers = Object.entries(coreManifest.peerDependencies).map(
    ([name, version]) => `${name}@${version}`
  );

  run(
    [
      "bun",
      "add",
      ...readdirSync(packs).map((file) => path.join(packs, file)),
      ...peers,
    ],
    copy
  );
  run(["bunx", "alchemy", "plan", "--stage", stage], copy);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
