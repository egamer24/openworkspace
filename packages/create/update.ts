import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { z } from "zod";

import { UPDATE_SCRIPT } from "./templates";

/** What npm says of @open-workspace/core's latest release. */
const latestSchema = z.object({
  version: z.string(),
  peerDependencies: z.record(z.string(), z.string()).default({}),
});

export type LatestRelease = z.infer<typeof latestSchema>;

const manifestSchema = z.looseObject({
  scripts: z.record(z.string(), z.string()).optional(),
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/** The packages released together under one version. */
const OWN_PACKAGES = new Set(["@open-workspace/core", "@open-workspace/email"]);

/** Versioned with effect, though core doesn't name them. */
const EFFECT_PLATFORMS = new Set([
  "@effect/platform-bun",
  "@effect/platform-node",
]);

export type VersionChange = { name: string; from: string; to: string };

/**
 * The project's package.json moved to `latest`: OpenWorkspace's packages to
 * its version, and Alchemy and Effect to the versions core was built with
 * (it pins them as peers), with the `update` script added if missing.
 */
export function updatedManifest(text: string, latest: LatestRelease) {
  const manifest = manifestSchema.parse(JSON.parse(text));
  const changes: VersionChange[] = [];

  const wanted = (name: string) => {
    if (OWN_PACKAGES.has(name)) return latest.version;

    if (EFFECT_PLATFORMS.has(name)) return latest.peerDependencies.effect;

    return latest.peerDependencies[name];
  };

  for (const field of ["dependencies", "devDependencies"] as const) {
    const deps = manifest[field];

    if (!deps) continue;

    for (const [name, from] of Object.entries(deps)) {
      const to = wanted(name);

      if (to && to !== from) {
        deps[name] = to;
        changes.push({ name, from, to });
      }
    }
  }

  const scripts = manifest.scripts ?? {};
  const addsScript = !scripts.update;

  if (addsScript) manifest.scripts = { ...scripts, update: UPDATE_SCRIPT };

  return {
    text: `${JSON.stringify(manifest, null, 2)}\n`,
    changes,
    addsScript,
  };
}

export type UpdateDeps = {
  latest: () => Promise<LatestRelease>;
  /** Runs a command in the project on this terminal; whether it succeeded. */
  run: (command: string[]) => Promise<boolean>;
  log: (line: string) => void;
};

const usage = `Usage: bunx @open-workspace/create update [--no-deploy]   (or bun run update), in your workspace's project

Moves @open-workspace/core and email to the latest release, with the Alchemy
and Effect versions it needs, installs them and deploys. Run again after a
failed install or deploy, it installs and deploys the same versions again.`;

/**
 * `bunx @open-workspace/create update`, run in a deployment project. Returns
 * the exit code.
 */
export async function main(
  args: string[],
  cwd = process.cwd(),
  deps: UpdateDeps = defaultDeps(cwd)
) {
  const unknown = args.filter((arg) => arg !== "--no-deploy");

  if (unknown.length) {
    deps.log(usage);

    return unknown.includes("--help") || unknown.includes("-h") ? 0 : 1;
  }

  const path = join(resolve(cwd), "package.json");
  let text: string;

  try {
    text = readFileSync(path, "utf-8");
  } catch {
    deps.log(`No package.json here. ${usage}`);

    return 1;
  }

  if (!text.includes('"@open-workspace/core"')) {
    deps.log(`This project doesn't use @open-workspace/core. ${usage}`);

    return 1;
  }

  const latest = await deps.latest();
  const updated = updatedManifest(text, latest);

  if (updated.changes.length) {
    for (const change of updated.changes) {
      deps.log(`${change.name} ${change.from} → ${change.to}`);
    }

    deps.log(
      `What changed: https://github.com/iivankin/openworkspace/releases/tag/v${latest.version}`
    );
  } else {
    // Installed and deployed again all the same: an earlier run may have
    // moved package.json and then failed to install or deploy.
    deps.log(`Already on OpenWorkspace ${latest.version}.`);
  }

  if (updated.changes.length || updated.addsScript) {
    writeFileSync(path, updated.text);
  }

  if (!(await deps.run([process.execPath, "install"]))) return 1;

  if (args.includes("--no-deploy")) {
    deps.log("Updated. Deploy with: bun run deploy");

    return 0;
  }

  return (await deps.run([process.execPath, "run", "deploy"])) ? 0 : 1;
}

function defaultDeps(cwd: string) {
  const deps: UpdateDeps = {
    async latest() {
      const response = await fetch(
        "https://registry.npmjs.org/@open-workspace/core/latest"
      );

      if (!response.ok) {
        throw new Error(`npm answered ${response.status}`);
      }

      return latestSchema.parse(await response.json());
    },
    async run(command) {
      const child = Bun.spawn(command, {
        cwd,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });

      return (await child.exited) === 0;
    },
    log: console.log,
  };

  return deps;
}
