import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, updatedManifest } from "../../update.ts";

const latest = {
  version: "0.6.0",
  peerDependencies: {
    alchemy: "2.0.0-beta.90",
    "@alchemy.run/cloudflare": "2.0.0-beta.90",
    "@alchemy.run/test": "2.0.0-beta.90",
    effect: "4.2.0",
  },
};

const project = {
  name: "acme",
  scripts: { deploy: "alchemy deploy --stage production" },
  dependencies: {
    "@open-workspace/core": "0.5.1",
    "@open-workspace/email": "0.5.1",
    "left-pad": "1.3.0",
  },
  devDependencies: {
    "@alchemy.run/cloudflare": "2.0.0-beta.85",
    "@effect/platform-bun": "4.1.3",
    alchemy: "2.0.0-beta.85",
    effect: "4.1.3",
    typescript: "7.0.2",
  },
};

describe("the updated package.json", () => {
  it("moves OpenWorkspace to the release, and Alchemy and Effect to its peers", () => {
    const updated = updatedManifest(JSON.stringify(project), latest);

    expect(JSON.parse(updated.text)).toEqual({
      name: "acme",
      scripts: {
        deploy: "alchemy deploy --stage production",
        update: "bunx @open-workspace/create@latest update",
      },
      dependencies: {
        "@open-workspace/core": "0.6.0",
        "@open-workspace/email": "0.6.0",
        "left-pad": "1.3.0",
      },
      devDependencies: {
        "@alchemy.run/cloudflare": "2.0.0-beta.90",
        "@effect/platform-bun": "4.2.0",
        alchemy: "2.0.0-beta.90",
        effect: "4.2.0",
        typescript: "7.0.2",
      },
    });
    expect(updated.changes).toEqual([
      { name: "@open-workspace/core", from: "0.5.1", to: "0.6.0" },
      { name: "@open-workspace/email", from: "0.5.1", to: "0.6.0" },
      {
        name: "@alchemy.run/cloudflare",
        from: "2.0.0-beta.85",
        to: "2.0.0-beta.90",
      },
      { name: "@effect/platform-bun", from: "4.1.3", to: "4.2.0" },
      { name: "alchemy", from: "2.0.0-beta.85", to: "2.0.0-beta.90" },
      { name: "effect", from: "4.1.3", to: "4.2.0" },
    ]);
    expect(updated.addsScript).toBe(true);
  });

  it("changes nothing on the latest release, with the script there", () => {
    const current = updatedManifest(JSON.stringify(project), latest).text;
    const again = updatedManifest(current, latest);

    expect(again.changes).toEqual([]);
    expect(again.addsScript).toBe(false);
    expect(again.text).toBe(current);
  });
});

describe("bunx @open-workspace/create update", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function inProject(manifest: { name: string }) {
    const dir = mkdtempSync(join(tmpdir(), "ow-update-"));
    dirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));

    return dir;
  }

  function deps(results: boolean[] = []) {
    const ran: string[][] = [];
    const lines: string[] = [];

    return {
      ran,
      lines,
      deps: {
        latest: () => Promise.resolve(latest),
        run: (command: string[]) => {
          ran.push(command.slice(1));

          return Promise.resolve(results.shift() ?? true);
        },
        log: (line: string) => lines.push(line),
      },
    };
  }

  it("installs and deploys the new versions", async () => {
    const dir = inProject(project);
    const run = deps();

    expect(await main([], dir, run.deps)).toBe(0);
    expect(run.ran).toEqual([["install"], ["run", "deploy"]]);
    expect(readFileSync(join(dir, "package.json"), "utf-8")).toContain(
      '"@open-workspace/core": "0.6.0"'
    );
  });

  it("stops before deploying when the install fails, or with --no-deploy", async () => {
    const failing = deps([false]);
    expect(await main([], inProject(project), failing.deps)).toBe(1);
    expect(failing.ran).toEqual([["install"]]);

    const noDeploy = deps();
    expect(await main(["--no-deploy"], inProject(project), noDeploy.deps)).toBe(
      0
    );
    expect(noDeploy.ran).toEqual([["install"]]);
  });

  it("finishes on a second run what a failed one started", async () => {
    const dir = inProject(project);

    expect(await main([], dir, deps([true, false]).deps)).toBe(1);

    const again = deps();
    expect(await main([], dir, again.deps)).toBe(0);
    expect(again.ran).toEqual([["install"], ["run", "deploy"]]);
  });

  it("does nothing outside an OpenWorkspace project", async () => {
    const run = deps();

    expect(await main([], inProject({ name: "other" }), run.deps)).toBe(1);
    expect(run.ran).toEqual([]);
  });
});
