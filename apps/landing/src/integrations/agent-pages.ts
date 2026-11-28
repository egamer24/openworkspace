import { readFile, writeFile } from "node:fs/promises";

import type { AstroIntegration } from "astro";
import { NodeHtmlMarkdown } from "node-html-markdown";
import { parse } from "node-html-parser";

export function agentPages() {
  return {
    name: "agent-pages",
    hooks: {
      "astro:build:done": async ({ dir, pages }) => {
        const converter = new NodeHtmlMarkdown({
          ignore: ["svg", "button", "nav", "footer", "dialog", "label"],
        });

        const paths = pages.map(({ pathname }) =>
          pathname.replaceAll(/^\/+|\/+$/gu, "")
        );

        const entries = await Promise.all(
          paths.map(async (path) => {
            const file = path || "index";

            const document = parse(
              await readFile(new URL(`${file}.html`, dir), "utf-8"),
              {
                blockTextElements: {
                  script: true,
                  style: true,
                  noscript: true,
                },
              }
            );

            const main =
              document.querySelector("[data-pagefind-body]") ??
              document.querySelector("main");

            if (!main) throw new Error(`Missing main content in ${file}.html`);

            for (const link of main.querySelectorAll("a[href]")) {
              const href = link.getAttribute("href") ?? "";

              if (!href.startsWith("/")) continue;
              const url = new URL(href, "https://openworkspace.dev");

              if (
                url.origin === "https://openworkspace.dev" &&
                paths.includes(url.pathname.slice(1))
              ) {
                link.setAttribute(
                  "href",
                  `${url.pathname === "/" ? "/index" : url.pathname}.md${url.search}${url.hash}`
                );
              }
            }

            // Shiki stores the language on the enclosing figure, outside the code fence.
            for (const block of main.querySelectorAll(
              "figure[data-language]"
            )) {
              const language = block.attributes["data-language"];
              block
                .querySelector("code")
                ?.setAttribute("class", `language-${language}`);
            }

            // Terminal lines use block-level spans, which have no line breaks in plain text.
            for (const line of main.querySelectorAll(".term-body .ln")) {
              line.insertAdjacentHTML("beforeend", "\n");
            }

            for (const panel of main.querySelectorAll(".install")) {
              const choices = panel.querySelectorAll("input[data-command]");

              const commands = choices.map(
                (input) => input.attributes["data-command"]
              );

              if (commands.length) {
                panel.set_content(
                  commands
                    .map((command) => `<p><code>${command}</code></p>`)
                    .join("")
                );
              }
            }

            const markdown = converter.translate(main.innerHTML);
            await writeFile(new URL(`${file}.md`, dir), `${markdown}\n`);

            const title =
              main
                .querySelector("h1")
                ?.textContent.trim()
                .replaceAll(/\s+/gu, " ") ?? file;

            return path === "404"
              ? ""
              : `- [${title}](https://openworkspace.dev/${file}.md)`;
          })
        );

        await writeFile(
          new URL("llms.txt", dir),
          `# OpenWorkspace\n\nTeam email and single sign-on on Cloudflare. Request any page with \`Accept: text/markdown\` or use the Markdown links below.\n\n${entries.filter(Boolean).join("\n")}\n`
        );
      },
    },
  } satisfies AstroIntegration;
}
