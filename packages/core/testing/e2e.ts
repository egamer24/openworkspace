import * as Test from "@alchemy.run/test/Core";
import type { StackDefinition } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { defineConfig, devices, expect } from "playwright/test";
import type { FullConfig, Page } from "playwright/test";
import { z } from "zod";

import { providers } from "../alchemy/index.ts";
import { required } from "../shared/invariant.ts";
import { destroyWithLocalObjects } from "./local-objects.ts";

/**
 * A package's Playwright suite: its test/e2e/*.spec.ts against the package's own
 * dev stack (dev/alchemy.run.ts), deployed locally on the `e2e_$USER` stage.
 * Each package gives the suite its own port, so it runs alongside
 * `bun run dev` and the other package's suite. Desktop and mobile projects.
 */
export function e2eConfig(props: { port: number }) {
  return defineConfig({
    testDir: ".",
    fullyParallel: false,
    workers: 1,
    retries: 0,
    // Deploys the stack locally on a fresh e2e stage and tears it down after.
    globalSetup: "./global-setup.ts",
    // Traces and failure output stay inside the suite (gitignored).
    outputDir: "./test-results",
    use: {
      baseURL: `http://localhost:${Number(process.env.E2E_PORT ?? props.port)}`,
      trace: "retain-on-failure",
    },
    projects: [
      { name: "desktop", use: { ...devices["Desktop Chrome"] } },
      {
        name: "mobile",
        use: { ...devices["iPhone 13"], browserName: "chromium" },
      },
    ],
  });
}

/** The stage e2e suites deploy on: `E2E_STAGE`, else `e2e_$USER`. */
export const e2eStage = () =>
  process.env.E2E_STAGE ??
  `e2e_${process.env.USER ?? process.env.USERNAME ?? "unknown"}`;

type DevStack = {
  default: Parameters<typeof Test.deploy>[1] & StackDefinition<never>;
  stackName: string;
};

/**
 * The global setup of a package's suite: deploys the package's dev stack
 * with Alchemy's test harness (dev mode, the e2e stage) and keeps it serving
 * until the run ends. Destroying it first means every run starts from
 * migrations and the demo seed, and the Worker's local Durable Object
 * storage, which a local destroy keeps, is removed too; otherwise mailboxes
 * would carry mail over. Returns the teardown.
 */
export async function deployE2eStack(
  config: FullConfig,
  load: () => Promise<DevStack>
) {
  const baseURL = required(
    config.projects[0]?.use.baseURL,
    "The e2e config's first project has a baseURL (e2eConfig sets it)"
  );

  // The dev stack reads these when it deploys.
  process.env.PORT = new URL(baseURL).port;
  process.env.ALLOW_MOCK_AUTH = "true";
  // The stack's hostname is the host the browser opens, so OIDC and SAML sign for baseURL.
  process.env.DEV_HOST = new URL(baseURL).hostname;
  const { default: stack, stackName } = await load();
  const stage = e2eStage();

  const options: Test.MakeOptions = {
    providers: providers(),
    dev: true,
    stage,
  };

  const scope = Scope.makeUnsafe("sequential");
  const sidecar = Test.makeSidecarHandle(options);

  const run = <A>(effect: Test.TestEffect<A>) =>
    Test.run(effect, options, scope, sidecar);

  const close = () =>
    Effect.runPromise(
      Effect.andThen(
        Scope.close(scope, Exit.void),
        sidecar?.close ?? Effect.void
      )
    );

  const destroy = () =>
    destroyWithLocalObjects(stackName, stage, () =>
      run(Test.destroy(options, stack, { scope }))
    );

  try {
    await destroy();

    const { workerUrl: url } = await run(
      Test.deploy(options, stack, { scope })
    );

    if (!url || new URL(url).port !== process.env.PORT) {
      throw new Error(`The e2e stack serves ${url}, not ${baseURL}`);
    }
  } catch (error) {
    await close();
    throw error;
  }

  return async () => {
    try {
      await destroy();
    } finally {
      await close();
    }
  };
}

const manifestShareTarget = z.object({
  share_target: z.object({
    action: z.string(),
    method: z.string(),
    enctype: z.string(),
    params: z.object({
      title: z.string(),
      text: z.string(),
      url: z.string(),
      files: z.tuple([z.object({ name: z.string() })]),
    }),
  }),
});

/** A file to share, as Playwright's `setInputFiles` takes one. */
type SharedFile = { name: string; mimeType: string; buffer: Buffer };

/**
 * Shares to the installed app the way the system's share sheet does: posts
 * the form the manifest's `share_target` describes from `page`, a signed-in
 * page of the app, once its service worker controls it. The service worker
 * takes the post and opens /share.
 */
export async function shareToApp(
  page: Page,
  shared: { title?: string; text?: string; url?: string; files?: SharedFile[] }
) {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        await navigator.serviceWorker.ready;

        return navigator.serviceWorker.controller !== null;
      })
    )
    .toBe(true);

  const { share_target: target } = manifestShareTarget.parse(
    await (await page.request.get("/manifest.webmanifest")).json()
  );

  const fields = (["title", "text", "url"] as const).flatMap((field) => {
    const value = shared[field];

    return value === undefined ? [] : [[target.params[field], value]];
  });

  await page.evaluate(
    ({ action, method, enctype, filesName, values }) => {
      const form = document.createElement("form");
      form.id = "e2e-share";
      form.action = action;
      form.method = method;
      form.enctype = enctype;

      for (const [name, value] of values) {
        const input = document.createElement("input");
        input.type = "hidden";
        input.name = name ?? "";
        input.value = value ?? "";
        form.append(input);
      }

      const files = document.createElement("input");
      files.type = "file";
      files.multiple = true;
      files.name = filesName;
      form.append(files);
      document.body.append(form);
    },
    {
      action: target.action,
      method: target.method,
      enctype: target.enctype,
      filesName: target.params.files[0].name,
      values: fields,
    }
  );

  const form = page.locator("#e2e-share");
  await form.locator("input[type=file]").setInputFiles(shared.files ?? []);
  await form.evaluate((element: HTMLFormElement) => element.submit());
}
