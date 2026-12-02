# Notes for coding agents

## Tests

- **Stack tests are the default.** `packages/*/test/stack` deploys the real
  Worker, D1, Durable Objects, R2 and queues locally (workerd) and calls them
  over HTTP. They found almost every real bug: D1's 100-bound-value limit,
  Durable Object SQLite quirks, alarm order, scopes and permissions. Test a
  fix or a feature there.
- **Unit tests only for pure functions whose risk is in their inputs**:
  parsers and validators fed many tricky inputs (quote parsing, mail headers,
  SSRF address spellings, mbox splitting, redirect URIs). Write them as
  input → literal expected output tables. Don't add unit tests that restate
  the code: an expected value built with the same helper, a builder echoing its
  fields, a constant or table checked against itself, a mock's canned answer,
  or one happy path the stack tests already cover.
- **E2E (Playwright)** only for what needs a browser: navigation and history,
  forms, the composer. Select by role and label.
- **Proving a test fails without the fix** is for security fixes and subtle
  bugs, not every change.

## Releases

- Before tagging, plan a real deployment with this checkout's packages:
  `bun scripts/plan-deployment.ts <deployment project>`. Nothing is deployed.
  The tests and `alchemy dev` never deploy to Cloudflare, so what only a
  deploy builds (tokens a module mints, its resources) is checked only there.
