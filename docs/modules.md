# Modules

A module adds an app to the workspace: its own tables, API routes, MCP tools,
permissions and OAuth scopes, webhook events, and screens. Mail
([`@open-workspace/email`](../packages/email/README.md)) is a module.

You write a module inside your deployment project and list it in
`alchemy.run.ts`. Each deploy builds it and applies its migrations.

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
scopes, an MCP tool, a webhook event, and an app at `/time-off`. It adds the
dependencies and a `db:generate:time-off` script to `package.json`, and lists
`TimeOff()` in `alchemy.run.ts` (or prints the lines to add).

Then:

1. `bun install`
2. `bun run db:generate:time-off` to create the first migration
3. `bun run deploy`

The scaffold leaves out Settings, Administration and permissions. Copy them
from Notes when you need them.

## How a module is built

A module has three parts:

| Part    | Type                   | Runs           | What it declares                                                                                       |
| ------- | ---------------------- | -------------- | ------------------------------------------------------------------------------------------------------ |
| Alchemy | `WorkspaceModuleInfra` | On deploy      | The module's `name`, its entry files and migrations, and the Cloudflare resources it binds             |
| Server  | `WorkspaceModule`      | In the Worker  | Routes, permissions, OAuth scopes, MCP tools, webhook events, and event, queue, mail and cron handlers |
| Client  | `ClientModule`         | In the browser | The app in the switcher, its screens, and Settings and Administration sections                         |

Code the parts share (ids, scopes, permissions, webhook events) goes in the
module's `shared/` folder and imports only `@open-workspace/core/shared`.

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

```ts
// modules/notes/worker/module.ts; index.ts (server.entry) exports it as default
export function notes() {
  return {
    name: NOTES_MODULE,
    accountApi: notesAccountApi,
    permissions: notesPermissions,
    oauthScopes: notesOauthScopes,
    webhookEvents: notesWebhookEvents,
    mcpTools: () => import("./mcp").then((tools) => tools.registerNotesTools),
  } satisfies WorkspaceModule;
}
```

```ts
// modules/notes/src/client.tsx
const notes: ClientModule = {
  name: NOTES_MODULE,
  app: { label: "Notes", Icon: NotebookPen, path: NOTES_PATH },
  routes: [
    {
      path: NOTES_PATH,
      Component: lazy(() =>
        import("./notes-page").then((m) => ({ default: m.NotesPage }))
      ),
    },
  ],
  webhookEvents: notesWebhookEvents,
};
export default notes;
```

Other `WorkspaceModuleInfra` fields:

| Field            | What it does                                                                                                                        |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `server.classes` | Durable Object and Container classes `server.entry` exports, so bindings can name them as `className`.                              |
| `env`            | Worker bindings: R2 buckets, Durable Objects, queues, plain values. An Effect for resources; `({ origin }) => …` to use the origin. |
| `secrets`        | Names of optional secrets, bound when set in the environment or `.env` at deploy.                                                   |
| `aiFeatures`     | `{ name: description }`. `ai.features` in alchemy.run.ts turns them on; the Worker gets one with `aiModel(env, name)`.              |
| `consumers`      | Queues the Worker consumes: `{ id, role, queue, settings }`. A batch goes to the server's `queues[role]`.                           |
| `crons`          | The module's own cron schedules (see [Cron](#cron)).                                                                                |
| `routes`         | Path prefixes outside `/api` the server's `routes` serve, e.g. `["/jmap"]`. Without it, the app's static files answer them.         |
| `client.assets`  | Folders copied into the app as they are: `{ from, to }`.                                                                            |
| `afterWorker`    | Runs once the Worker exists, with its name and the workspace's `domains`, e.g. to route mail to it.                                 |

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

Import core and mail only through these entry points. Anything else can change
in any release. The doc comments in each entry file are the reference.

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

Your tables live in the workspace's D1 database, next to core's. They can
reference core's tables, such as `users.id`, imported from
`@open-workspace/core/schema`. Declare them with Drizzle, generate migrations
with `drizzle-kit generate`, and query with `createDb(c.env.DB)`.

Each module's migrations run after core's and are tracked separately, so they
never conflict with others.

- Prefix table names with the module's name (Notes uses `notes` and
  `note_preferences`). All modules share one namespace.
- Never change the module's `name` once deployed. Renaming it runs every
  migration again.
- Never edit, rename or delete a deployed migration. Add new ones.

## Routes, scopes and permissions

`accountApi` is a Hono app mounted under `/api`. Put `requireAuth` in front,
and give each route the OAuth scope a token needs with `oauthScope(...)`. A
route without a scope refuses tokens. Browser sessions don't use scopes.

```ts
const ownNotes = new Hono<AppEnv>()
  .use("*", requireAuth)
  .get("/", oauthScope(NOTES_READ_SCOPE), async (c) => { … })
  .post("/", oauthScope(NOTES_WRITE_SCOPE), zValidator("json", noteInputSchema), async (c) => { … });
```

| Field             | What it is                                                                                                                                                                                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oauthScopes`     | `{ group, title, scopes: [{ id, label, byDefault? }] }`. Ids are `area.name`, lowercase letters and underscores. Mark the everyday ones `byDefault`.                                                                                                              |
| `permissions`     | What an administrator can grant a member: `{ id, label, description, scope }`. Guard their routes with `requirePermission(id)`, under `/api/admin/<section>`.                                                                                                     |
| `teamPermissions` | `{ id, label, description }`: what a team's members may do with what the team holds, set per member in the team editor (mail's `send_mail`). A new member gets all of them. On a team for everyone, members hold them all (`teamMembership.permissions` is null). |
| `mcpTools`        | A loader for the MCP tools. Register each through `tool(scope)`, and implement it by calling your own routes through `api`, so a token only sees what its scopes allow.                                                                                           |
| `webhookEvents`   | `{ [event]: { label, description } }`. Declare them once in `shared/` and set them on both the server and client parts. Send them with `queueWebhookEvent`.                                                                                                       |
| `routes`          | Routes outside `/api`, mounted at the Worker root. List their prefixes in `WorkspaceModuleInfra.routes` too.                                                                                                                                                      |

Permission, team permission and scope ids are unique across the workspace.

## Hooks

Core calls a module's `hooks` when people or teams change. Each runs for every
module, even when another module's fails.

| Hook                                 | When it runs                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------- |
| `personCreating(db, person)`         | A person is being added. Returns D1 statements core runs in the batch that adds them.     |
| `personCreated(env, userId)`         | After an invitation or a restore added someone. A failure is logged.                      |
| `personRenamed(db, person)`          | An administrator renames someone. Returns D1 statements core runs with the rename.        |
| `teamsChanged(env, teamIds)`         | After teams' members, their team permissions, or "everyone" changed. A failure is logged. |
| `personErased(env, userId, actorId)` | An administrator deletes a disabled person, before core deletes anything of theirs.       |
| `sessionsRevoked(db, userId)`        | All of a person's sessions are revoked. Returns D1 statements core runs in its own batch. |

- `personCreating` gets `{ id, name, email, createdByUserId, now }`. The
  person signs in as `email`, on one of the workspace's `domains`. If one of
  its statements fails (say, the address is taken), the person isn't added.
  Mail creates the mailbox here.
- In `personErased`, delete what the module keeps for the person (rows, R2
  objects, Durable Object state), and give what they made for the workspace
  to `actorId`. A failure stops the deletion and the administrator can retry,
  so make it idempotent. A module row that still references the person or a
  team through a foreign key blocks the deletion.

## Events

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

### MCP events

`mcpEvents` offers the module's own events to MCP clients
([Events](mcp-and-jmap.md#events)). Make each with `mcpEvent`:

```ts
mcpEvents: {
  "invoice.paid": mcpEvent({
    description: "An invoice was paid.",
    scope: "billing.read", // what a client needs to subscribe
    arguments: z.object({ customer: z.string().optional() }), // what a subscription may narrow by
    payload: z.object({ invoiceId: z.string(), customer: z.string() }),
    data: async (env, source) => invoiceSummary(env, source), // built once from the event's webhook source
    matches: (data, args) => !args.customer || data.customer === args.customer,
  }),
},
```

### Resources

Some events are about a resource people open one by one: mail's
`email.received` is about a mailbox. Declare the kind in `resources`, and name
it on the event: `resource: "mailbox"` on its declaration, `resourceId` on its
source.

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

- `access` is a table or view of who can open which. The webhook editor
  lists what `list` returns.
- Core adds the argument (`mailboxes`) to MCP subscriptions and delivers only
  to people who can open the resource.
- A webhook gets the event only for the resources it names, and only while
  whoever saved it may still route them (administrators: any).

## Cron

`scheduled(controller, env, ctx)` runs on core's hourly cron (`17 * * * *`).
For a schedule of its own, list it in `WorkspaceModuleInfra`:

```ts
crons: ["0 3 * * *"], // five single-spaced fields
```

`scheduled` then also runs for it, with `controller.cron` naming the schedule
that fired. It never runs for another module's schedule. All modules together
may have at most five distinct schedules (Cloudflare's limit on Workers Free).

## Checks

The Worker refuses to start, or the deploy fails, if:

- two modules use the same name, permission, scope, webhook event, queue role
  or binding, or a binding core uses;
- two modules handle incoming mail (`email`);
- a module handles an event no module sends;
- a server factory returns a module with a different name than its
  `WorkspaceModuleInfra`;
- a cron schedule is malformed, or there are more than five;
- a protected resource is invalid (see [Protected resources](#protected-resources)).

In the browser, a Settings or Administration section, `person` or `team`
section, `notifications` block or share target whose id is taken is left out,
with an error in the console.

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
  from the mailbox, or `INVALID` when the message is invalid.
- `mailEventData(event)` gives an `email.received` or `email.sent` event's
  `{ mailbox, email }`.
- `readReceivedMessage(env, { mailboxId, messageId })` gives a received
  message's raw MIME, with every part (an invitation's `text/calendar`, say),
  or null for a sent or deleted one.

## Push notifications

People turn notifications on per browser under **Settings → Notifications**.
That one subscription serves every module. A module decides whom to notify:

```ts
import { sendPush } from "@open-workspace/core/module";

await sendPush(env, event.userId, {
  title: "Standup in 5 minutes",
  body: "Room 2 · until 10:30",
  url: `/calendar/${event.id}`, // a path in the app; opened when it's clicked
  tag: `event-${event.id}`, // a newer push with the same tag replaces it
});
```

- `sendPush` queues one delivery per device of the person, if they're active,
  and resolves once queued. A delivery is retried while the push service is
  down and dropped after 15 minutes.
- To let people choose what notifies them (mail does it per mailbox), keep
  the preference in your own tables and Settings section, and check it before
  calling `sendPush`.
- A module with its own push protocol (mail's JMAP push) gets the VAPID keys
  from `vapidConfiguration(env)`, and checks a URL it is given with
  `isPublicPushEndpoint`.

## Protected resources

A module that speaks its own protocol to apps (mail's JMAP; a calendar's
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
  scopes). It works only on routes that check it with `resourceAccessToken`.
  Tokens for `/api`, MCP or another resource are refused there, and this one
  is refused on them.
- `resourceChallenge` is the `WWW-Authenticate` value for a 401.
- An administrator's app that asks only for the module's scopes and names no
  resource gets a token for the module's first one (a mail app gets JMAP).
- List the path in `WorkspaceModuleInfra.routes` too. The Worker refuses to
  start if a path isn't lowercase segments, overlaps core's (`/api`, `/mcp`,
  `/oauth`, `/.well-known`, …) or another resource, has no route in the
  module's `routes`, or the module has no `oauthScopes`.

## Backups

With [backups](configuration.md#backups) on, the daily snapshot includes each
module that sets `backup` on its `WorkspaceModule`, one batch at a time:

```ts
backup: {
  // One batch; resolves to where the next one starts, or null when done.
  async export(env, snapshot) {
    const after = snapshot.cursor;
    const page = await notesAfter(env, after, 500);
    snapshot.writeLines("notes", page.map((note) => ({ id: note.id, title: note.title, body: note.body })));
    return page.length === 500 ? page.at(-1).id : null;
  },
  // The scopes of the routes that write a line's data.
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

| Field                                                           | What it does                                                                                              |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `cursor`                                                        | What the last batch returned.                                                                             |
| `writeLines(folder, lines)`                                     | Writes JSON lines. Use a folder for each kind of data that restores on its own.                           |
| `putObject({ body, size, sha256 }, { extension, contentType })` | Stores a file once and resolves to its name, `<sha256>.<extension>`. Put that name in a line as `object`. |
| `error(message)`                                                | Shown under **Administration → Backups**.                                                                 |

### Export

- Keep a batch to a few hundred subrequests. A repeated batch must write the
  same lines again.
- For `putObject`, `body` is a stream (an R2 object's `body`) or bytes. Pass
  the size and hex SHA-256 you recorded when you stored the file. Core
  streams it, so it needn't fit in memory. A wrong hash rejects and stores
  nothing. For bytes without a hash, use `backupObject(bytes)` from
  `@open-workspace/core/module`.
- An object already stored isn't read again. Objects no snapshot refers to
  are deleted.

```ts
const file = await env.FILES.get(row.r2Key);
const object = await snapshot.putObject(
  { body: file.body, size: row.size, sha256: row.sha256 },
  { extension: "bin", contentType: row.contentType }
);
snapshot.writeLines("files", [{ id: row.id, object }]);
```

### Restore

- `import backup` restores core's data, then passes each of the module's
  lines to `restore`. A restore can run again after a failure, so add what's
  missing and leave what exists.
- A line runs only if the administrator's sign-in holds the scopes
  `restoreScopes` returns; otherwise it's reported as skipped and sent again
  on the next run. Return the scopes of the routes that write the same data.
  Check a scope that depends on the object's content in `restore`, with
  `holdsScope(c, scope)`.
- A line that names an object gets it as `object`: `{ body, size, sha256 }`,
  with `body` streamed from the request. If the bytes don't match the name,
  the stream fails before its last byte. Store it with a call that
  fails when the stream does, such as R2's `put(key, object.body)`, and
  commit nothing before the stream ends. Read small objects with
  `new Response(object.body).text()`.
- Each object goes in one request, so it can be as large as Cloudflare
  allows for the plan: 100 MB on Free and Pro, 200 MB on Business, 500 MB on
  Enterprise. A larger one is reported as failed.

Data that sets the module up with people and teams, such as mail's addresses,
goes in core's part of the snapshot instead, through `backup.workspace`:

- `export(db)` returns it as JSON.
- `restore(c, data, context)` runs within core's restore, after people and
  teams and before SSO apps and webhooks. `context` maps each backed-up
  person to who they are here (`personId`). It returns `{ restored,
  resourceIds }`: how many of each it added, and each backed-up resource's
  new id, which core uses to restore webhooks that named it.

## Screens

The client entry exports a `ClientModule`. Load every screen with `lazy()`.

- Build screens from `@open-workspace/core/ui`. Start a full-page app's header
  like the others: the workspace logo, `<AppSwitcher current={MODULE} />`, and
  the account menu.
- Use the theme's color tokens (`bg-surface`, `text-muted-foreground`, …) so
  light and dark mode both work.
- Keep the screens in the client entry's folder. Tailwind scans only
  that one.
- In `package.json`, list React, React Router, TanStack Query and sonner at
  core's versions, if the module imports them.
- `background` is a component mounted while someone is signed in, e.g. for a
  realtime connection.
- To save a request when the app opens, `bootstrap.load` on `WorkspaceModule`
  returns what the first screen needs, and `seed` on `ClientModule` puts it in
  the query cache.

## People, teams and notifications

These `ClientModule` fields put a module's parts in core's screens:

| Field           | What it adds                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------- |
| `person`        | Panels below a person's card under **Administration → People**: `{ id, Component }`, which gets `{ user }`.     |
| `team`          | Panels below a saved team's card under **Administration → Teams**: `{ id, Component }`, which gets `{ team }`.  |
| `notifications` | Blocks on **Settings → Notifications**, below this device's switch, e.g. mail's choice of mailboxes.            |
| `personErasure` | A sentence on what the module's `personErased` deletes, e.g. "Their notes are deleted.", for **Delete person**. |

A `person` or `team` panel draws itself (`adminPanelClass`, `AdminPanelHeader`,
`AdminPanelBody` from `@open-workspace/core/ui`) and saves with its own
buttons. Guard its routes with `requirePermission("manage_people")` or
`requirePermission("manage_teams")`. A route about a person also takes
`guardUserTarget("<param>")`, so only administrators act on an administrator.

## Share targets

The installed app is in the system's share sheet. What is shared opens
**/share**, which lists the `shareTargets` on `ClientModule` that accept it, or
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
  `files` patterns (`"image/*"`, `"application/pdf"`, `"*/*"`). Otherwise
  it is offered if it accepts `text`.
- If `open` doesn't navigate, the app opens home. If it rejects, the error
  shows and the person can pick again.
- In Playwright, `shareToApp(page, shared)` from
  `@open-workspace/core/testing/e2e` shares the way the share sheet does.

## Slots

A module can let others add to its screens. It declares a slot named
`<module>.<slot>` on `ClientExtensions` from `@open-workspace/core/ui`, and
reads the entries with `moduleExtensions`, in the order the modules are listed:

```ts
declare module "@open-workspace/core/ui" {
  interface ClientExtensions {
    "calendar.eventActions": EventAction;
  }
}

const actions = moduleExtensions("calendar.eventActions");
```

Other modules add entries through `extensions` on their `ClientModule`. A
slot's types come from the module that declares it, so that module must be
installed.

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

- Prefix an entry's `id` with the module's name, so it is unique in its slot.
- Content types are compared without parameters. A card shows once, for the
  message's first matching part. A received invitation's `text/calendar` part
  is one of the message's attachments.
- `content()` downloads the attachment or part as a `Blob`.
- A `run` that rejects shows its error to the person. A recipient source that
  rejects or is slow adds nothing, and never holds up mail's suggestions.
- A link is inserted only for `http:`, `https:` and `mailto:` addresses.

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
