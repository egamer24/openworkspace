#!/usr/bin/env bun
/**
 * Runs the Notes example as a deployment project outside this repository:
 * packs @open-workspace/core and @open-workspace/email as npm would publish
 * them, copies the example to a temporary directory, installs the tarballs
 * and the example's other
 * dependencies there with `bun install` (nothing resolves from the
 * monorepo), adds a module with the scaffold (`create module tasks`),
 * typechecks it all, and runs the example's Playwright suite, which deploys
 * core, mail and Notes on Alchemy's local runtime.
 *
 *   bun examples/notes-module/test/outside-monorepo.ts [--keep] [-- playwright args]
 *
 * `--keep` leaves the project in place (its path is printed); a failed run
 * always does.
 */
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const exampleDir = path.resolve(import.meta.dirname, "..");
const packagesDir = path.resolve(exampleDir, "../../packages");
const createCli = path.resolve(exampleDir, "../../packages/create/index.ts");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const separator = args.indexOf("--");
const playwrightArgs = separator === -1 ? [] : args.slice(separator + 1);

const work = realpathSync(
  mkdtempSync(path.join(tmpdir(), "openworkspace-notes-"))
);

const project = path.join(work, "notes-example");

function run(command: string[], cwd: string, env: Record<string, string> = {}) {
  console.log(`\n$ ${command.join(" ")}  (in ${cwd})`);

  const result = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });

  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited with ${result.exitCode}`);
  }
}

let failed = false;

try {
  // The packages as published: only their package.json `files`, resolved
  // through their `exports`.
  const tarballs = Object.fromEntries(
    ["core", "email"].map((name) => {
      run(
        ["bun", "pm", "pack", "--destination", work, "--quiet"],
        path.join(packagesDir, name)
      );

      const tarball = new Bun.Glob(`open-workspace-${name}-*.tgz`)
        .scanSync({ cwd: work, absolute: true })
        .next().value;

      if (!tarball) throw new Error(`bun pm pack wrote no ${name} tarball`);

      return [`@open-workspace/${name}`, `file:${tarball}`];
    })
  );

  const skip = new Set(["node_modules", ".alchemy", "test-results"]);
  cpSync(exampleDir, project, {
    recursive: true,
    filter: (source) =>
      !skip.has(path.basename(source)) &&
      path.basename(source) !== "outside-monorepo.ts",
  });

  const manifest = JSON.parse(
    readFileSync(path.join(project, "package.json"), "utf-8")
  );

  Object.assign(manifest.dependencies, tarballs);
  writeFileSync(
    path.join(project, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`
  );

  run(["bun", "install"], project);
  // The scaffold, as `bunx @open-workspace/create module tasks` runs it: the
  // module it writes installs, gets its first migration, and typechecks.
  run(["bun", createCli, "module", "tasks"], project);
  run(["bun", "install"], project);
  run(["bun", "run", "db:generate:tasks"], project);
  run(["bunx", "tsc", "-p", "modules/tasks"], project);
  run(["bun", "run", "typecheck"], project);
  // Bun runs Playwright: Node refuses to strip types from core's .ts files under node_modules.
  run(["bun", "run", "test:e2e", ...playwrightArgs], project);
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  if (failed || keep) console.log(`\nThe project is in ${project}`);
  else rmSync(work, { recursive: true, force: true });
}

process.exitCode = failed ? 1 : 0;
