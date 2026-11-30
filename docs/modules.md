# Modules

A module adds an app to the workspace. It can bring its own database tables,
API routes, MCP tools, permissions and OAuth scopes, webhook events, and
screens: an app in the switcher, Settings sections, and Administration
sections. Mail ([`@open-workspace/email`](../packages/email/README.md)) is a
module.

You write a module inside your deployment project and list it in
`alchemy.run.ts`. Each deploy builds the listed modules and applies their
migrations, so you don't register or publish anything.

```ts
// alchemy.run.ts
import { Email } from "@open-workspace/email/alchemy";

import { Notes } from "./modules/notes/alchemy.ts";

OpenWorkspace({
  hostname: "mail.acme.com",
  mailDomains: ["acme.com"],
  modules: [Email(), Notes()],
});
```

[`examples/notes-module`](../examples/notes-module) is a complete example with
every part this page mentions.

## Scaffold

In your deployment project, run:

```sh
bunx @open-workspace/create module time-off
```

This writes `modules/time-off/` with a table, an API route with read and write
scopes, an MCP tool, a webhook event, and an app at `/time-off`. It also adds
the dependencies and a `db:generate:time-off` script to `package.json`, and
lists `TimeOff()` in `alchemy.run.ts`, or prints the lines to add.

Then:

1. `bun install`
2. `bun run db:generate:time-off` to create the first migration
3. `bun run deploy`

The scaffold leaves out Settings, Administration and permissions. Copy them
from Notes when you need them.

## How a module is built

A module has three parts. Code they share (ids, scopes, permissions, webhook
events) goes in the module's `shared/` folder and imports only
`@open-workspace/core/shared`.

| Part    | Type                   | Runs           | What it declares                                                                                |
| ------- | ---------------------- | -------------- | ----------------------------------------------------------------------------------------------- |
| Alchemy | `WorkspaceModuleInfra` | On deploy      | The module's `name`, its entry files and migrations, and the Cloudflare resources it binds      |
| Server  | `WorkspaceModule`      | In the Worker  | Routes, permissions, OAuth scopes, MCP tools, webhook events, and queue, mail and cron handlers |
| Client  | `ClientModule`         | In the browser | The app in the switcher, its screens, and Settings and Administration sections                  |

```ts
// modules/notes/alchemy.ts
export function Notes() {
  return {
    name: NOTES_MODULE, // "notes", never changed
    server: { entry: join(import.meta.dirname, "index.ts") },
    migrations: join(import.meta.dirname, "migrations"),
    client: { entry: join(import.meta.dirname, "src", "client.tsx") },
  } satisfies WorkspaceModuleInfra;
}
```

## Public API

Import core only through these entry points; anything else can change in any
release. The doc comments in each entry file are the reference.

| Entry                                                                       | Where it runs | What's in it                                                                                                                 |
| --------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| [`@open-workspace/core/alchemy`](../packages/core/alchemy/index.ts)         | Deploy        | `OpenWorkspace`, `WorkspaceModuleInfra`, `OidcClient`, `SamlApp`, `Webhook`, and their types                                 |
| [`@open-workspace/core/module`](../packages/core/worker/module-api.ts)      | Worker        | `WorkspaceModule`, auth and permission middleware, the database, MCP and webhook helpers, AI helpers                         |
| [`@open-workspace/core/schema`](../packages/core/worker/db/schema.ts)       | Worker, tools | Core's tables (`users`, `teams`, `mailboxes`, `mailboxAccess`…), for a module's schema and queries; loads in drizzle-kit too |
| [`@open-workspace/core/shared`](../packages/core/shared/index.ts)           | Both          | Permission and webhook event types, email address helpers, `invariant`, `required`                                           |
| [`@open-workspace/core/ui`](../packages/core/src/ui.ts)                     | Browser       | `ClientModule`, UI components, admin panel layout, `AppSwitcher`, `useAuth`, the API client                                  |
| [`@open-workspace/core/dev`](../packages/core/dev/stack.ts)                 | Local         | `devWorkspaceStack`, `demoSeed`                                                                                              |
| [`@open-workspace/core/testing`](../packages/core/testing/index.ts)         | `bun test`    | `testWorkspaceStack`, `deployTestStack`, `useFreshWorkspace`, MCP token helpers                                              |
| [`@open-workspace/core/testing/worker`](../packages/core/testing/worker.ts) | Test Worker   | `testWorker` and test hooks                                                                                                  |
| [`@open-workspace/core/testing/e2e`](../packages/core/testing/e2e.ts)       | Playwright    | `e2eConfig`, `deployE2eStack`                                                                                                |

## Tables and migrations

Your tables live in the workspace's D1 database, next to core's, and can
reference core's tables such as `users.id` (import them from
`@open-workspace/core/schema`). Declare them with Drizzle and
generate migrations with `drizzle-kit generate`. Read and write with
`createDb(c.env.DB)`.

Once you've deployed, keep these stable:

- The module's `name`. Renaming it makes every migration run again.
- Migration files. Add new ones; never edit, rename or delete a deployed one.

Prefix table names with the module's name (Notes uses `notes` and
`note_preferences`), because all modules share one namespace.

## Routes, scopes and permissions

Routes are Hono apps mounted under `/api`. Put `requireAuth` in front, and give
each route the OAuth scope a token needs with `oauthScope(...)`. A route
without a scope refuses tokens. Browser sessions don't use scopes.

```ts
const ownNotes = new Hono<AppEnv>()
  .use("*", requireAuth)
  .get("/", oauthScope(NOTES_READ_SCOPE), async (c) => { … })
  .post("/", oauthScope(NOTES_WRITE_SCOPE), zValidator("json", noteInputSchema), async (c) => { … });
```

- Scopes are named `area.name`, in lowercase letters and underscores. Mark the
  everyday ones `byDefault`.
- Permissions are what an administrator can grant a member. Guard their
  routes with `requirePermission(id)`, under `/api/admin/<section>`.
- A `teamAddress` section on `ClientModule` adds settings to a team's address
  under **Administration → Teams**, such as a shared inbox's signature. Call
  `useAddressSection({ dirty, save })` from `@open-workspace/core/ui`: **Save
  address** saves the address, then calls `save` for each dirty section, and
  keeps the editor open with the error if one throws. Guard the routes `save`
  calls with `requirePermission("manage_teams")`. The section gets the form's
  `delivery` (and `forwardTo`); unmount it when it no longer applies.
- A `userAddress` section does the same under **Administration → People**,
  with `requirePermission("manage_people")`.
- An address delivers as `inbox`, `list` (a team's mailing list), `alias`
  (into `aliasOf`) or `forward` (to `forwardTo`), and an inbox may be its
  domain's `catchAll`. `hooks.mailboxSaved` runs after an address is created
  or changed, and `hooks.mailboxDeleted` after one is deleted, including the
  aliases deleted with it.
- Create and delete addresses with `createMailboxAddress` and
  `deleteMailboxAddress` from `@open-workspace/core/module`, never by writing
  `mailboxes`. They validate the address, send the `mailbox.*` webhooks and run
  the hooks; checking who may create it is up to you. An alias takes the owner
  of the mailbox it delivers into, and `createdByUserId` names who it was made
  for.
- `hooks.mailboxAccessChanged` runs when someone may have lost access to a
  mailbox. If the module keeps something per person and mailbox, recheck it
  against `mailboxAccess` (`canSend`) and `users.status` (a disabled person
  keeps their `mailboxAccess` rows). For a team's mailing list, which isn't in
  `mailboxAccess`, check `teamMembership`.
- `hooks.personErased` runs when an administrator deletes a disabled person
  for good, before core deletes anything of theirs. Delete what the module
  keeps for them outside their own addresses (rows, R2 objects, Durable
  Object state); their addresses follow through `mailboxDeleted`. A failure
  stops the deletion and the administrator can try again, so make it
  idempotent.
- `scheduled` runs on core's hourly cron (`17 * * * *`). For a schedule of
  its own, a module lists it in `crons` on `WorkspaceModuleInfra` (five
  single-spaced fields, e.g. `0 3 * * *`); `scheduled` then also runs for
  it, with `controller.cron` naming the one that fired, never for another
  module's. The Worker gets one Cron Trigger per distinct schedule, and a
  deploy asking for more than five fails (Cloudflare's limit on Workers
  Free).
- Register MCP tools through `tool(scope)`, and implement them by calling your
  own routes through `api`, so a token only sees what its scopes allow.
- Declare webhook events once in `shared/`, on both the server and client
  parts, and send them with `queueWebhookEvent`.
- Send a push notification with `sendPush(env, userId, { title, body, url, tag })`
  (see [Push notifications](#push-notifications)).

The Worker refuses to start if two modules use the same name, permission,
scope, webhook event or queue role, if two handle incoming mail, or if a
module's server factory returns a module of another name than its
`WorkspaceModuleInfra`. A deploy fails if a module binds a name core or
another module binds.

## Push notifications

Core keeps each person's devices: they turn notifications on for a browser
under **Settings → Notifications**, and that one subscription serves every
module (a browser has a single one for the app). A module only decides who
hears about what:

```ts
import { sendPush } from "@open-workspace/core/module";

await sendPush(env, event.userId, {
  title: "Standup in 5 minutes",
  body: "Room 2 · until 10:30",
  url: `/calendar/${event.id}`, // a path in the app; opened when it's clicked
  tag: `event-${event.id}`, // a newer push with the same tag replaces it
});
```

`sendPush` queues one delivery per device of the person, if they're active,
and resolves once queued. A delivery is retried on its own when the push
service is down and dropped after 15 minutes; a device the push service says
is gone is forgotten. Without Web Push configured it does nothing. To let
people choose what notifies them (mail does it per mailbox), keep the
preference in the module's tables and its own Settings section, and check it
before calling `sendPush`.

`OpenWorkspace({ pushContact })` sets the contact push services see. A module
that speaks a push protocol of its own (mail's JMAP push) gets the server's
VAPID keys from `vapidConfiguration(env)`, and checks a URL it is given with
`isPublicPushEndpoint`.

## Protected resources

A module that speaks a protocol of its own to apps (mail's JMAP; a calendar's
CalDAV, say) declares it as an OAuth protected resource. Apps then get tokens
issued for that endpoint alone ([RFC 8707](https://www.rfc-editor.org/rfc/rfc8707)),
and find where to sign in from its metadata
([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728)).

```ts
// WorkspaceModule
routes: davRoutes, // serves /dav and everything under it
protectedResources: [{ path: "/dav", name: "Acme calendar (CalDAV)" }],
```

```ts
const davRoutes = new Hono<AppEnv>().use("/dav/*", async (c, next) => {
  const identity = await resourceAccessToken(c, "/dav");

  if (!identity) {
    c.header("www-authenticate", resourceChallenge(c, "/dav"));

    return c.text("Sign in with OAuth", 401);
  }

  // identity.user, identity.scopes (the module's, that the person may still use)
  await next();
});
```

- Core serves the metadata at `/.well-known/oauth-protected-resource/dav`, and
  accepts `https://<host>/dav` as a token's `resource`.
- A token for it carries only the module's `oauthScopes` (and identity
  scopes): others an app asks for are dropped before consent. It works on the
  module's routes that check it with `resourceAccessToken`, and nowhere else:
  not on `/api`, MCP or another module's resource. A token for any of those is
  refused there.
- `resourceChallenge` is the `WWW-Authenticate` for a 401: the metadata's
  address and the scopes the resource takes, and `error="invalid_token"` when
  the request sent a token.
- An administrator's app that asks only for the module's scopes and names no
  resource gets a token for the module's first one (a mail app gets JMAP).
- List the path in `WorkspaceModuleInfra.routes` too, so it runs on the
  Worker. The Worker refuses to start if a path isn't lowercase segments,
  overlaps core's (`/api`, `/mcp`, `/oauth`, `/.well-known`, …) or another
  resource, has no route in the module's `routes`, or the module has no
  `oauthScopes`.

## Backups

With [backups](configuration.md#backups) on, the daily snapshot includes each
module that sets `backup` on its `WorkspaceModule`, a batch at a time:

```ts
backup: {
  // One batch; resolves to where the next one starts, or null when done.
  async export(env, snapshot) {
    const after = snapshot.cursor;
    const page = await notesAfter(env, after, 500);
    snapshot.writeLines("notes", page.map((note) => ({ id: note.id, title: note.title, body: note.body })));
    return page.length === 500 ? page.at(-1).id : null;
  },
  // What the routes that write a line's data require: core skips the line
  // for a sign-in without it.
  restoreScopes: () => ["notes.write"],
  // One line back from `import backup`: add it unless it exists.
  async restore(c, { folder, line, object }) {
    const note = noteLineSchema.parse(line);
    const added = await insertNoteIfMissing(c.env, note);
    return { status: added ? "restored" : "exists" };
  },
},
```

`snapshot` has:

- `cursor`: what the last batch returned. Keep a batch small (a few hundred
  subrequests). A repeated batch must write the same lines again.
- `writeLines(folder, lines)`: writes JSON lines. Use a folder for each kind of
  data that restores on its own.
- `putObject({ body, size, sha256 }, { extension, contentType })`: stores an
  object once and resolves to its name, `<sha256>.<extension>`. Refer to it in
  a line as `object`. `body` is a stream (an R2 object's `body`) or bytes;
  give the size and SHA-256 (hex) you recorded when you stored the file, and
  core streams it into the backup bucket, so a file needn't fit the Worker's
  memory. R2 checks the hash: a wrong one rejects, and nothing is stored. An
  object already stored isn't read again. For bytes in memory without a
  hash, `backupObject(bytes)` from `@open-workspace/core/module` computes it.
  Objects no snapshot refers to are deleted.
- `error(message)`: shown under **Administration → Backups**.

```ts
const file = await env.FILES.get(row.r2Key);
const object = await snapshot.putObject(
  { body: file.body, size: row.size, sha256: row.sha256 },
  { extension: "bin", contentType: row.contentType }
);
snapshot.writeLines("files", [{ id: row.id, object }]);
```

`import backup` restores core's data, then passes each of the module's lines
to `restore`. A line that names an object gets it as `object`: `{ body, size,
sha256 }`, with `body` streamed from the request. Core checks the bytes
against the name as they pass, and the stream fails before its last byte if
they don't match, so write it where reading it to the end decides, such as
R2's `put(key, object.body)`, and commit nothing before it has ended. Core
then refuses the line. Read small objects with
`new Response(object.body).text()`.

Each object goes in one request, so it can be as large as Cloudflare takes
for the workspace's plan: 100 MB on Free and Pro, 200 MB on Business, 500 MB
on Enterprise. A larger request is refused and the line reported as failed.

A line runs only if the administrator's sign-in holds the scopes
`restoreScopes` returns for the line; otherwise it's reported as skipped and
sent again on the next run. Return the scopes of the routes that write the
same data, so a restore can do no more than the module's API. A scope that
depends on what the object holds is `restore`'s to check, with `holdsScope(c,
scope)`. A restore can run again after a failure, so add what's missing and
leave what exists.

## Screens

The client entry exports a `ClientModule`. Load every screen with `lazy()`.

- Build screens from `@open-workspace/core/ui`, and start a full-page app's
  header like the others: the workspace logo, `<AppSwitcher current={MODULE} />`,
  and the account menu.
- Use the theme's color tokens (`bg-surface`, `text-muted-foreground`, …) so
  light and dark mode both work.
- Keep the screens in the client entry's folder, because Tailwind only scans
  that folder.
- In `package.json`, list React, React Router, TanStack Query and sonner at
  core's versions, if the module imports them.

## Test locally

`@open-workspace/core/dev` runs the workspace on your computer with demo data
and a demo sign-in. You don't need a Cloudflare account.

```ts
// dev.run.ts
const { stack, stackName } = devWorkspaceStack({
  stack: "NotesExampleDev",
  modules: [Notes()],
  seed: [demoSeed],
  port: 5180,
});
export { stackName };
export default stack;
```

Run `ALLOW_MOCK_AUTH=true alchemy dev dev.run.ts`, open the app, and choose
**Open seeded local demo**.

For automated tests, see how the Notes example uses
`@open-workspace/core/testing` and `/testing/e2e`. Projects that use them need
`@alchemy.run/test` in their devDependencies, and Playwright must run under Bun
(`bun --bun playwright test`).
