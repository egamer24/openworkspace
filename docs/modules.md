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
  domains: ["acme.com"],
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

| Part    | Type                   | Runs           | What it declares                                                                                       |
| ------- | ---------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| Alchemy | `WorkspaceModuleInfra` | On deploy      | The module's `name`, its entry files and migrations, and the Cloudflare resources it binds             |
| Server  | `WorkspaceModule`      | In the Worker  | Routes, permissions, OAuth scopes, MCP tools, webhook events, and event, queue, mail and cron handlers |
| Client  | `ClientModule`         | In the browser | The app in the switcher, its screens, and Settings and Administration sections                         |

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

The rest of `WorkspaceModuleInfra`:

| Field            | What it does                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `server.classes` | Durable Object and Container classes `server.entry` exports, so bindings can name them as `className`.                                                                       |
| `env`            | Worker bindings: R2 buckets, Durable Objects, queues, plain values. An Effect when they come from resources; a function `({ origin }) => …` when they need the app's origin. |
| `secrets`        | Names of optional secrets, bound when set in the environment or `.env` at deploy.                                                                                            |
| `aiFeatures`     | AI features the module offers, `{ name: description }`. `ai.features` in alchemy.run.ts turns them on; the Worker gets one with `aiModel(env, name)`.                        |
| `consumers`      | Queues the Worker consumes: `{ id, role, queue, settings }`. A batch goes to the server's `queues[role]`.                                                                    |
| `crons`          | Cron schedules of the module's own (see [Cron](#cron)).                                                                                                                      |
| `routes`         | Path prefixes outside `/api` the module's `routes` serve, e.g. `["/jmap"]`. Without it, the app's static files answer them.                                                  |
| `client.assets`  | Folders copied into the app as they are: `{ from, to }`.                                                                                                                     |
| `afterWorker`    | Runs once the Worker exists, with its name and the workspace's `domains`, e.g. to route mail to it.                                                                          |

Type the bindings by extending the global `Env`:

```ts
// modules/notes/worker/bindings.d.ts
declare global {
  interface Env {
    NOTES_FILES: R2Bucket;
  }
}
export {};
```

## Public API

Import core and mail only through these entry points; anything else can change in any
release. The doc comments in each entry file are the reference.

| Entry                                                                       | Where it runs | What's in it                                                                                                     |
| --------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------- |
| [`@open-workspace/core/alchemy`](../packages/core/alchemy/index.ts)         | Deploy        | `OpenWorkspace`, `WorkspaceModuleInfra`, `OidcClient`, `SamlApp`, `Webhook`, and their types                     |
| [`@open-workspace/core/module`](../packages/core/worker/module-api.ts)      | Worker        | `WorkspaceModule`, auth and permission middleware, the database, MCP, webhook and push helpers, AI helpers       |
| [`@open-workspace/core/schema`](../packages/core/worker/db/schema.ts)       | Worker, tools | Core's tables (`users`, `teams`, `teamMembership`…), for a module's schema and queries; loads in drizzle-kit too |
| [`@open-workspace/core/shared`](../packages/core/shared/index.ts)           | Both          | Permission and webhook event types, email address helpers, `invariant`, `required`                               |
| [`@open-workspace/core/ui`](../packages/core/src/ui.ts)                     | Browser       | `ClientModule`, UI components, admin panel layout, `AppSwitcher`, `useAuth`, the API client                      |
| [`@open-workspace/core/dev`](../packages/core/dev/stack.ts)                 | Local         | `devWorkspaceStack`, `demoSeed`                                                                                  |
| [`@open-workspace/core/testing`](../packages/core/testing/index.ts)         | `bun test`    | `testWorkspaceStack`, `deployTestStack`, `useFreshWorkspace`, MCP token helpers                                  |
| [`@open-workspace/core/testing/worker`](../packages/core/testing/worker.ts) | Test Worker   | `testWorker` and test hooks                                                                                      |
| [`@open-workspace/core/testing/e2e`](../packages/core/testing/e2e.ts)       | Playwright    | `e2eConfig`, `deployE2eStack`, `shareToApp`                                                                      |
| [`@open-workspace/email/module`](../packages/email/worker/module-api.ts)    | Worker        | Mail for other modules: `sendMail`, `mailEventData`, `readReceivedMessage` (see [Sending mail](#sending-mail))   |
| [`@open-workspace/email/client`](../packages/email/src/extensions.ts)       | Browser       | Types of mail's slots (see [Mail's slots](#mails-slots))                                                         |

## Tables and migrations

Your tables live in the workspace's D1 database, next to core's, and can
reference core's tables such as `users.id` (import them from
`@open-workspace/core/schema`). Declare them with Drizzle and
generate migrations with `drizzle-kit generate`. Read and write with
`createDb(c.env.DB)`.

Each module's migrations are a history of their own, recorded in
`__alchemy_migrations_<name>` and applied after core's, so a module added
later or a new core migration never conflicts with them.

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
- Team permissions (`teamPermissions`) are what a team's members may do with
  what the team holds, set per member in the team editor: mail's `send_mail`
  lets a member send from the team's addresses. A new member gets every one;
  everyone on a team for everyone holds them all (`teamMembership.permissions`
  is then null). Ids are unique across the workspace.
- Register MCP tools through `tool(scope)`, and implement them by calling your
  own routes through `api`, so a token only sees what its scopes allow.
- Declare webhook events once in `shared/`, on both the server and client
  parts, and send them with `queueWebhookEvent`.
- Paths outside `/api` go in the server's `routes`, mounted at the Worker
  root, and their prefixes in `WorkspaceModuleInfra.routes`.

## Hooks and events

### Hooks

Core calls a module's `hooks` when people or teams change. Each runs for
every module, even when another module's fails.

| Hook                                 | Runs                                                                                                  |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| `personCreating(db, person)`         | When a person is added. Returns D1 statements core runs in the batch that adds them (mail's mailbox). |
| `personCreated(env, userId)`         | After an invitation or a restore added someone. A failure is logged.                                  |
| `personRenamed(db, person)`          | When an administrator renames someone. Returns D1 statements core runs with the rename.               |
| `teamsChanged(env, teamIds)`         | After teams' members, their team permissions, or "everyone" changed. A failure is logged.             |
| `personErased(env, userId, actorId)` | When an administrator deletes a disabled person, before core deletes anything of theirs.              |
| `sessionsRevoked(db, userId)`        | When all of a person's sessions are revoked. Returns D1 statements core runs in its own batch.        |

- A person signs in as `users.email`, on one of the workspace's `domains`.
  If a `personCreating` statement fails, as when the address is already
  taken, the person isn't added.
- An administrator deletes a disabled person under **Administration →
  People**. In `personErased`, delete what the module keeps for them (rows,
  R2 objects, Durable Object state), and give what they made for the
  workspace to `actorId`. A failure stops the deletion and the
  administrator can try again, so make it idempotent. A row of the module
  that still references the person or a team (a foreign key) keeps it from
  being deleted.

### Events

`on` handles webhook events: core's, mail's or another module's.

```ts
on: {
  "email.received": async (env, event) => {
    const { mailbox, email } = mailEventData(event);
    // …
  },
},
```

- A handler runs from a queue after the change is stored, and gets every
  event of its type. `event.data` is what a webhook's payload has under
  `data`.
- A failed handler is retried with backoff, up to five attempts. It may also
  run twice for one event, so use `event.id` to do the work once.
- The Worker refuses to start if a module handles an event no module sends.

`mcpEvents` offers the module's own events to MCP clients
([Events](mcp-and-jmap.md#events)), each made with `mcpEvent`: the scope a
client needs, the arguments a subscription may narrow it by, and the small
payload it carries, built once from the event's webhook source.

```ts
mcpEvents: {
  "invoice.paid": mcpEvent({
    description: "An invoice was paid.",
    scope: "billing.read",
    arguments: z.object({ customer: z.string().optional() }),
    payload: z.object({ invoiceId: z.string(), customer: z.string() }),
    data: async (env, source) => invoiceSummary(env, source),
    matches: (data, args) => !args.customer || data.customer === args.customer,
  }),
},
```

An event can be about something people open one by one, a resource: mail's
`email.received` is about a mailbox. The module declares the kind in
`resources`, with a view of who can open which and a list for the webhook
editor, and the event names it (`resource: "mailbox"` on its declaration,
`resourceId` on its source). Core then adds the resource's argument
(`mailboxes`) to subscriptions and delivers only to people who can open it,
and a webhook gets it only for the resources it names while whoever saved
it may route them (administrators: any).

```ts
resources: {
  mailbox: {
    label: "Mailboxes",
    argument: { name: "mailboxes", description: "Mailbox ids to listen to." },
    access: { from: mailboxAccess, resourceId: mailboxAccess.mailboxId, userId: mailboxAccess.userId },
    list: (db) => db.select({ id: mailboxes.id, label: mailboxAddressSql }).from(mailboxes),
  },
},
```

### Cron

`scheduled(controller, env, ctx)` runs on core's hourly cron (`17 * * * *`).
For a schedule of its own, a module lists it in `WorkspaceModuleInfra`:

```ts
crons: ["0 3 * * *"], // five single-spaced fields
```

`scheduled` then also runs for it, with `controller.cron` naming the one that
fired. It never runs for another module's schedule. The Worker gets one Cron
Trigger per distinct schedule, and a deploy asking for more than five in all
fails (Cloudflare's limit on Workers Free).

### Checks

The Worker refuses to start, or the deploy fails, if:

- two modules use the same name, permission, scope, webhook event, queue role
  or binding, or a binding core uses;
- two modules handle incoming mail (`email`);
- a module handles an event no module sends;
- a server factory returns a module of another name than its
  `WorkspaceModuleInfra`;
- a cron schedule is malformed, or there are more than five;
- a protected resource is invalid (see [Protected resources](#protected-resources)).

A Settings or Administration section, a `person` or `team` section, a
`notifications` block or a share target whose id is taken is left out, with an
error in the browser console.

## Sending mail

With mail installed, other modules send and read mail through
`@open-workspace/email/module`. List `@open-workspace/email` as a dependency
(or a peer dependency, for a published module).

```ts
import { MailSendError, sendMail } from "@open-workspace/email/module";

const { messageId } = await sendMail(env, {
  mailboxId,
  userId, // who sends it: an active person who can send from the mailbox
  idempotencyKey: event.id, // the same key sends one message
  to: ["guest@example.com"],
  subject: "Standup",
  text: "See the invitation.",
  attachments: [
    {
      filename: "invite.ics",
      contentType: "text/calendar; method=REQUEST",
      content: ics,
    },
  ],
});
```

- The message is sent as if the person wrote it: stored in the mailbox's Sent,
  archived, and announced as `email.sent`.
- It throws `MailSendError` with `code` `FORBIDDEN` when the person can't send
  from the mailbox, or `INVALID` when the message is.
- `mailEventData(event)` gives an `email.received` or `email.sent` event's
  `{ mailbox, email }`.
- `readReceivedMessage(env, { mailboxId, messageId })` gives a received
  message's raw MIME, with every part (an invitation's `text/calendar`, say),
  or null for a sent or deleted one.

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
and resolves once queued. A delivery is retried while the push service is
down and dropped after 15 minutes. To let people choose what notifies them
(mail does it per mailbox), keep the preference in the module's own tables
and Settings section, and check it before calling `sendPush`.

A module with a push protocol of its own (mail's JMAP push) gets the VAPID
keys from `vapidConfiguration(env)`, and checks a URL it is given with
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

What sets the module up again with people and teams, such as mail's
addresses, goes in core's part of the snapshot instead: `backup.workspace`
exports it as JSON, and its `restore` runs within core's, after people and
teams and before SSO apps and webhooks, with who each backed-up person is
here. It answers how many of each it added, and each backed-up resource's id
here, so a webhook that named it comes back naming it.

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
- `background` is a component mounted while someone is signed in, e.g. for a
  realtime connection.
- To skip a request when the app opens, `bootstrap.load` on `WorkspaceModule`
  returns what the first screen needs, and `seed` on `ClientModule` puts it in
  the query cache.

## People, teams and notifications

More fields of `ClientModule` put a module's parts in core's screens:

| Field           | What it adds                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `person`        | Panels below a person's card under **Administration → People**: `{ id, Component }`, which gets `{ user }`.     |
| `team`          | Panels below a saved team's card under **Administration → Teams**, which get `{ team }`.                        |
| `notifications` | Blocks on **Settings → Notifications**, below this device's switch, e.g. mail's choice of mailboxes.            |
| `personErasure` | A sentence on what the module's `personErased` deletes, e.g. "Their notes are deleted.", for **Delete person**. |

A `person` or `team` section draws its own panel (`adminPanelClass`,
`AdminPanelHeader`, `AdminPanelBody` from `@open-workspace/core/ui`) and
saves on its own, with its own buttons, through
routes guarded with `requirePermission("manage_people")` or
`requirePermission("manage_teams")`. A route about a person also takes
`guardUserTarget("<param>")`, so only administrators act on an
administrator, as on core's own routes.

## Share targets

The installed app is in the system's share sheet. What is shared opens
**/share**, which lists the `shareTargets` on `ClientModule` that take it, or
goes straight to the only one:

```ts
shareTargets: [
  {
    id: "notes.save",
    label: "Save as note",
    Icon: NotebookPen,
    accepts: { text: true, files: ["text/*"] },
    open: async (shared, { navigate }) => {
      await addNote(shared.title ?? "Shared", shared.text ?? "");
      navigate("/notes");
    },
  },
],
```

- `shared` has `title`, `text`, `url` (each may be missing) and `files`.
- With files shared, a target is offered if each file matches one of its
  `files` patterns (`"image/*"`, `"application/pdf"`, `"*/*"`); without, if it
  takes `text`.
- The shared content is dropped once a target's `open` has it. If `open`
  doesn't navigate, the app opens home; if it rejects, the error shows and the
  person can pick again.
- In Playwright, `shareToApp(page, shared)` from
  `@open-workspace/core/testing/e2e` shares the way the share sheet does.

## Slots

A module can let others add to its screens. It declares a slot, named
`<module>.<slot>`, on `ClientExtensions` from `@open-workspace/core/ui`, and
reads the entries with `moduleExtensions`, in the order the modules are listed:

```ts
declare module "@open-workspace/core/ui" {
  interface ClientExtensions {
    "calendar.eventActions": EventAction;
  }
}

const actions = moduleExtensions("calendar.eventActions");
```

Other modules give entries in `extensions` on their `ClientModule`. A slot's
types come from the module that declares it, so they need it installed.

### Mail's slots

Import their types from `@open-workspace/email/client`:

```ts
import type { MessageAction } from "@open-workspace/email/client";

const createNote: MessageAction = {
  id: "notes.create",
  label: "Create note",
  Icon: NotebookPen,
  run: (message) => addNote(message.subject),
};

// ClientModule
extensions: { "email.messageActions": [createNote] },
```

| Slot                      | Entry                               | Shown                                                                                                                                                                                                |
| ------------------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `email.messageActions`    | `{ id, label, Icon, run(message) }` | In a message's **More actions**. `run` gets `mailboxId`, `messageId`, `conversationId`, `subject`, `from` and `date`.                                                                                |
| `email.attachmentActions` | `{ id, label, Icon, run(file) }`    | In an attachment's menu. `run` gets `mailboxId`, `messageId`, the `attachment` (`id`, `filename`, `contentType`, `size`) and `content()`.                                                            |
| `email.messageCards`      | `{ id, contentTypes, Component }`   | Above a message's text when it has a part of one of `contentTypes`, e.g. `text/calendar`. Gets `mailboxId`, `messageId` and the `part`.                                                              |
| `email.composerSources`   | `{ id, label, Icon, Component }`    | In the composer's attach menu, opened in a dialog. Gets `onPick(files)`, which attaches the files like ones from the device, and `onClose()`.                                                        |
| `email.composerInserts`   | `{ id, label, Icon, Component }`    | In the composer's toolbar (a menu when there are several), opened in a dialog. Gets `insert({ text })` or `insert({ link: { url, text } })`, which puts it at the cursor, and `onClose()`.           |
| `email.recipientSources`  | `{ id, search(query, { signal }) }` | In the recipient fields' suggestions, after mail's own, each address once. `search` resolves to `{ name?, address }[]`.                                                                              |
| `email.messagePanels`     | `{ id, label, Icon, Component }`    | A toggle in the conversation's toolbar opens it beside the conversation, or in a sheet on narrow screens. Gets `mailboxId`, `messageId`, `conversationId` and `from` of the latest incoming message. |

- Content types are compared without parameters. A card shows once, for the
  message's first matching part. A received invitation's `text/calendar` part
  is one of the message's attachments.
- `content()` downloads the attachment or part as a `Blob`.
- A `run` that rejects shows its error to the person. A recipient source that
  rejects or is slow adds nothing, and never holds mail's suggestions.
- A link is inserted only for `http:`, `https:` and `mailto:` addresses.
- Prefix an entry's `id` with the module's name, so it is unique in its slot.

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
