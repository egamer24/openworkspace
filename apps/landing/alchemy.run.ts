import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "OpenWorkspaceLanding",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    // Only page requests need format negotiation. The asset layer serves images, fonts and scripts directly.
    const site = yield* Cloudflare.Website.StaticSite("Landing", {
      command: "bun run build",
      outdir: "dist",
      main: "./worker/index.ts",
      // The docs pages come from the repository's docs/, outside this
      // directory, so a docs change has to trigger a rebuild too.
      memo: { include: ["**/*", "../../docs/*.md"], lockfile: true },
      assets: {
        runWorkerFirst: [
          "/",
          "/docs",
          "/docs/*",
          "/index.md",
          "/docs.md",
          "/404",
          "/404.md",
        ],
        htmlHandling: "auto-trailing-slash",
        notFoundHandling: "404-page",
      },
      domain: "openworkspace.dev",
    });

    return { url: site.url };
  })
);
