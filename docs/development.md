# Development

This page is for people working on the OpenWorkspace repository itself.

## Repository layout

| Path                    | What's there                                                              |
| ----------------------- | ------------------------------------------------------------------------- |
| `packages/core`         | The workspace: accounts, teams, SSO, MCP, webhooks, the browser app shell |
| `packages/email`        | The mail module                                                           |
| `packages/create`       | `bun create @open-workspace`, and the `import` and `module` commands      |
| `examples/notes-module` | A deployment project with a small example module                          |
| `apps/landing`          | [openworkspace.dev](https://openworkspace.dev), including these docs      |
| `docs`                  | These docs                                                                |
| `tools/oxlint`          | Vendored lint rules                                                       |
| `scripts/release.ts`    | Publishes the packages to npm                                             |

## Run locally

You need [Bun](https://bun.sh) at the version in `package.json`'s
`packageManager`. You also need Docker for the Office preview, the stack tests
and the e2e tests.

```sh
bun install
bun run dev
```

This serves core and `Email()` at [http://localhost:5173](http://localhost:5173).
Choose **Open seeded local demo** to sign in without a passkey. The demo has an
administrator, a member, an invited person, teams, and sample mail on
`demo.example`. Mail you send is written to `.alchemy/local/email`.

- To see the invitation and recovery screens, open
  `/invite/demo-invitation-token` (signed out) or
  `/recover/demo-recovery-token`.
- To serve core alone, without modules, run `bun run dev` in `packages/core`.
  It uses port 5175.
- Image resizing uses Sharp locally. It fits non-square images inside the
  square instead of cropping them as production does.

## Checks

```sh
bun run lint           # oxlint; lint:fix applies safe fixes
bun run format         # oxfmt; format:check only reports
bun run typecheck
bun run test           # unit and stack tests in every package
bun run test:e2e       # Playwright for core and email, then the Notes example
```

Lint and format use [Ultracite](https://www.ultracite.ai)'s oxlint and oxfmt
presets plus the vendored [anti-slop](../tools/oxlint/anti-slop/SOURCE.md)
rules. Each rule turned off in `oxlint.config.ts` has a stated reason. To
disable a rule on one line, write `// oxlint-disable-next-line rule -- reason`.

CI runs lint, the format check, typecheck and unit tests on pull requests and
pushes to `master`. Run the stack and e2e tests locally.

## Tests

Tests live in the package they test:

- `test/unit` runs with plain `bun test` and needs no Worker.
- `test/stack` deploys a real stack in Alchemy's local runtime and calls it
  over HTTP. A test Worker adds routes under `/api/__test` to reach the
  database, storage, queues, inbound mail and the cron. Each file starts from
  an empty workspace.
- `test/e2e` runs Playwright (desktop and mobile) against the package's dev
  stack.

Module authors can use the published test helpers in
`packages/core/testing`.

Dev, stack and e2e runs each use their own stage (`dev_$USER`, `test_$USER`,
`e2e_$USER`), so they can run at the same time.

`bun run test:example` packs core, copies the Notes example out of the
repository, installs it, adds a module with the scaffold, and runs its tests.
Add `--keep` to keep the project afterwards.

## Schema changes

Run `bun run db:generate` in the package that owns the table. In
`packages/email` this generates both the D1 migrations and the mailbox's own
database migrations. Put SQL that Drizzle can't express in a custom migration
(`drizzle-kit generate --custom`). There are no database triggers.

## Docs and website

`apps/landing` builds `/docs/<name>` from this folder. Link between docs with
relative paths, such as `[Webhooks](webhooks.md#verify-deliveries)`. Add each
new doc to `apps/landing/src/docs.ts`.

```sh
bun run dev:site       # http://localhost:4321
bun run build:site
bun run preview:site
```

Pushes to `master` that change the site or `docs/` deploy it
(`.github/workflows/landing.yml`). To deploy by hand, run `bun run deploy` in
`apps/landing`.

The site's screenshots, its link preview (`og.png`) and the README's picture
come from the local demo. If you change what they show, retake them all while
`bun run dev` is running:

```sh
bun run --cwd apps/landing screenshots
```

## Release

1. Collect admin-facing changes under `## Unreleased` in the root
   `CHANGELOG.md`.
2. Before tagging, move them under a version heading such as
   `## 1.2.3 — 2026-11-21`. Use `### Added`, `### Changed` and `### Fixed` as
   needed, and put manual steps under `### Upgrade notes`.
3. Push the matching tag, such as `v1.2.3`.

The workflow checks the package versions and the changelog section, publishes
core, email and create to npm with trusted publishing, and creates a GitHub
Release with that section as its notes. A retry skips anything already
published. Administration reads stable GitHub Releases to show what changed
since the installed version.
