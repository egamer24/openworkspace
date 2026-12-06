import type { McpServer } from "@modelcontextprotocol/server";
import type {
  SQLiteColumn,
  SQLiteTable,
  SQLiteView,
} from "drizzle-orm/sqlite-core";
import type { Context, Hono } from "hono";

import { workspaceScopePattern } from "../shared/oidc";
import { CORE_PATHS } from "../shared/paths";
import { coreQueueRoles } from "../shared/queues";
import {
  coreWebhookEvents,
  mergeWebhookEvents,
  webhookEventPattern,
} from "../shared/webhooks";
import type { WebhookEventDeclaration } from "../shared/webhooks";
import { corePermissions } from "../shared/workspace";
import type {
  PermissionDefinition,
  TeamPermissionDefinition,
} from "../shared/workspace";
import type { SessionCompanion } from "./auth/session";
import type { Database } from "./db/client";
import type { ModuleWebhookSource } from "./db/json";
import type { AppEnv } from "./env";
import type { McpEventDefinition } from "./events/definition";
import type { BatchStatement } from "./lib/batch";
import type { JsonValue } from "./lib/json";
import type { AccountApiClient } from "./mcp/account-client";
import { coreScopeIds } from "./oidc/scopes";

/**
 * A workspace module such as mail: its HTTP routes, Cloudflare event
 * handlers, MCP tools, and the hooks core calls when people or addresses
 * change. A module's `WorkspaceModuleInfra.server` names the factory that
 * returns it; the generated Worker entry passes it to `createWorkspace`.
 */
export type WorkspaceModule = {
  /** Stable id, also shown to the browser app, e.g. "email". */
  name: string;
  /**
   * Routes under /api that act for the signed-in person. The MCP server
   * reaches them in-process, so they are also its tools' backend.
   */
  accountApi?: Hono<AppEnv>;
  /**
   * Parts of the workspace this module lets an administrator hand to a
   * member, listed with core's in the people editor. Ids are unique across
   * the workspace. Routes the module serves under /api/admin/<section> are
   * left to the module to authorize, e.g. with `requirePermission(id)`.
   */
  permissions?: PermissionDefinition[];
  /**
   * What the module lets a team's members do with what the team holds
   * (e.g. mail's "send_mail"), set per member in the team editor. Ids are
   * unique across the workspace; `team_membership.permissions` holds them.
   */
  teamPermissions?: TeamPermissionDefinition[];
  /**
   * OAuth scopes the module's routes and MCP tools require besides its
   * permissions' (e.g. "mail.read"), with what the consent screen says.
   * Anyone may grant them; the routes still check what the person can open.
   */
  oauthScopes?: ModuleOauthScopes;
  /**
   * What the module's events can be about that people open one by one,
   * e.g. mail's mailboxes, keyed by kind ("mailbox"). An event naming one
   * (`WebhookEventDeclaration.resource`) carries it in its source
   * (`resourceId`): a webhook gets it only for the resources it names,
   * while whoever saved it may still route them, and an MCP client only
   * while its person can open them.
   */
  resources?: Record<string, ModuleResource>;
  /**
   * Webhook events the module sends, with what the webhook editor says;
   * the same declaration as its `ClientModule.webhookEvents`.
   */
  webhookEvents?: Record<string, WebhookEventDeclaration>;
  /**
   * Which of the module's `webhookEvents` MCP clients may subscribe to (the
   * MCP Events extension), and how: made with `mcpEvent`.
   */
  mcpEvents?: Record<string, McpEventDefinition>;
  /**
   * Handlers for webhook events (core's, this module's or another's, e.g.
   * "email.received"), run from the webhook queue after the change is
   * stored, with the payload a webhook gets. A failed handler is retried a
   * few times with backoff, and may also run twice: use `event.id` to do
   * the work once.
   */
  on?: Record<string, ModuleEventHandler>;
  /**
   * The module's part of GET /api/bootstrap, the browser app's first request:
   * what it shows first for the URL the app opens at, so the browser does not
   * ask for it separately (the client module's `seed` puts it in its query
   * cache). `companion` runs in the session lookup's D1 batch, scoped to the
   * session like `requireAuthWith`'s; `load` runs only for a valid session,
   * signed in as it, in parallel with the other modules', and gets the
   * companion's result. A failed `load` leaves the module out.
   */
  bootstrap?: {
    companion?: SessionCompanion;
    /** Resolves to what the client module's `seed` reads, sent as JSON. */
    load: (
      c: Context<AppEnv>,
      input: { pathname: string; search: URLSearchParams; companion: unknown }
    ) => Promise<object>;
  };
  /** Other routes, mounted at the Worker root (e.g. /api/downloads). */
  routes?: Hono<AppEnv>;
  /**
   * OAuth protected resources (RFC 9728) the module serves in `routes`,
   * such as mail's JMAP at "/jmap": an app may ask for a token for one
   * (RFC 8707), which works there and nowhere else, and carries only the
   * module's `oauthScopes`. Its routes check such a token with
   * `resourceAccessToken`.
   */
  protectedResources?: ModuleProtectedResource[];
  /** Incoming mail for an address in the workspace; at most one module may handle it. */
  email?: (
    message: ForwardableEmailMessage,
    env: Env,
    ctx: ExecutionContext
  ) => Promise<void>;
  /**
   * Queue consumers by role, e.g. "office-previews": the `role` of the
   * module's `WorkspaceQueueConsumer`, which `QUEUE_NAMES` maps to the
   * queue's deployed name.
   */
  queues?: Record<string, QueueConsumer>;
  /**
   * Runs on core's hourly cron (`CORE_CRON`, "17 * * * *") and on the
   * module's own schedules (`WorkspaceModuleInfra.crons`), never on another
   * module's; `controller.cron` is the schedule that fired, as written.
   */
  scheduled?: (
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ) => Promise<void>;
  /**
   * Loads the module's MCP tool registration. A loader, so the MCP SDK and
   * the tools load only with the first MCP request.
   */
  mcpTools?: () => Promise<McpToolRegistrar>;
  /**
   * Builds the payload of a webhook event from a source of this kind that
   * the module queued (`{ kind, resourceId?, ... }`), sent as the event's
   * JSON `data`; core's own kind is "data".
   */
  webhookSources?: Record<
    string,
    (env: Env, source: ModuleWebhookSource) => Promise<object>
  >;
  /**
   * The module's part of each backup snapshot, and how `import backup` puts
   * it back (docs/modules.md#backups). Core writes its own data first, then
   * each module's, in install order.
   */
  backup?: ModuleBackup;
  hooks?: {
    /**
     * A person is being added (an invitation, the first administrator, a
     * restore), signing in as `email`. Returns the statements that set up
     * what the module keeps for them (mail: their personal mailbox at that
     * address), run in the D1 batch that adds them: if one fails (a unique
     * address taken, say), the person isn't added.
     */
    personCreating?: (
      db: Database,
      person: {
        id: string;
        name: string;
        email: string;
        createdByUserId: string;
        now: Date;
      }
    ) => BatchStatement[];
    /**
     * A person was invited or restored (`personCreating` ran); runs after,
     * e.g. to announce what was set up for them. A failure is logged.
     */
    personCreated?: (env: Env, userId: string) => Promise<void>;
    /**
     * An administrator renamed a person. Returns the statements that follow
     * the new name (mail: their personal mailbox's name), run with the
     * rename's.
     */
    personRenamed?: (
      db: Database,
      person: { id: string; name: string; now: Date }
    ) => BatchStatement[];
    /**
     * Teams' members, permissions or "everyone" changed (who may open what
     * the team holds). Runs after the change is stored; a failure is logged.
     */
    teamsChanged?: (env: Env, teamIds: readonly string[]) => Promise<void>;
    /**
     * An administrator (`actorId`) is deleting a disabled person for good.
     * Delete what the module keeps for them (rows, R2 objects, Durable
     * Object state), and hand to `actorId` what they made for the
     * workspace that stays. Runs before core deletes anything: a failure
     * stops the deletion and the person stays, so the administrator can try
     * again. It may run again after a failure, so it must be idempotent.
     */
    personErased?: (env: Env, userId: string, actorId: string) => Promise<void>;
    /**
     * Every session of a person was revoked: they were disabled, or
     * recovered their account. Returns the statements that drop what the
     * module keeps per device, run in the revocations' D1 batch.
     */
    sessionsRevoked?: (db: Database, userId: string) => BatchStatement[];
    /** Local demo data, created when the seeded demo workspace opens. */
    seedDemo?: (
      env: Env,
      input: { db: Database; userId: string }
    ) => Promise<void>;
  };
};

/** A webhook event as a module's `on` handler gets it. */
export type ModuleEvent = {
  /** The same for every delivery of this event, to webhooks too. */
  id: string;
  type: string;
  occurredAt: Date;
  /** What the event's webhook payload has under `data`. */
  data: object;
};

export type ModuleEventHandler = (
  env: Env,
  event: ModuleEvent
) => Promise<void>;

/**
 * A module's OAuth scopes: listed under `title` on the consent screen and in
 * settings, as group `group`. A scope `byDefault` is what a self-registered
 * app (an MCP client) gets when it asks for nothing, with offline_access.
 */
export type ModuleOauthScopes = {
  group: string;
  title: string;
  scopes: { id: string; label: string; byDefault?: boolean }[];
  /**
   * Other names apps may ask for some of `scopes` by, e.g. a standard one:
   * a request for one gets those scopes, and the server's metadata lists it.
   */
  aliases?: Record<string, string[]>;
};

/**
 * A protected resource of a module: the routes at `path` (e.g. "/jmap") and
 * under it. Its metadata is at /.well-known/oauth-protected-resource<path>,
 * named `name`. Without a resource in the request, an administrator's app
 * that asks only for the module's scopes gets a token for its first one.
 */
export type ModuleProtectedResource = { path: string; name: string };

/**
 * A module's backups. `export` writes one batch through `snapshot` and
 * resolves to where the next batch starts, or null when the module's part
 * is done; it is called again, possibly in a later run of the hourly job,
 * with that cursor. A batch may be repeated after an interruption, so it
 * must write the same lines again.
 *
 * `restore` gets one line back from `import backup` (in a request of an
 * administrator), with its object streamed in when the line names one, and
 * adds what the workspace is missing; it never overwrites what exists.
 *
 * `restoreScopes` names the OAuth scopes a line's restore needs: those of
 * the module's routes that write the same data. Core checks them first
 * (`holdsScope`: a permission's scope needs the permission, which an
 * administrator's session holds) and skips a line the request lacks them
 * for. It sees the line only; a scope that depends on the object's content
 * is `restore`'s to check, with `holdsScope`.
 *
 * `workspace` is the module's part of core.json: what sets it up again
 * with people and teams (mail: its addresses), before any line is restored.
 */
export type ModuleBackup = {
  export: (env: Env, snapshot: BackupSnapshot) => Promise<string | null>;
  restoreScopes: (item: Omit<BackupRestoreItem, "object">) => string[];
  restore: (
    c: Context<AppEnv>,
    item: BackupRestoreItem
  ) => Promise<BackupRestoreResult>;
  workspace?: {
    /** Kept in core.json under the module's name. */
    export: (db: Database) => Promise<JsonValue>;
    /**
     * Puts it back as core's restore does its own: after people and teams,
     * before SSO apps and webhooks, adding only what is missing. Answers
     * how many of each it added (e.g. `{ addresses: 3 }`), and each
     * backed-up resource's id here (a mailbox's), so the webhooks that
     * named it come back naming it.
     */
    restore: (
      c: Context<AppEnv>,
      data: JsonValue,
      context: WorkspaceRestoreContext
    ) => Promise<{
      restored: Record<string, number>;
      resourceIds: ReadonlyMap<string, string>;
    }>;
  };
};

/** What core's restore hands a module's `workspace.restore`. */
export type WorkspaceRestoreContext = {
  /** Who a backed-up person is here, or their backed-up id if not. */
  personId: (backupId: string) => string;
  /** Who is here now, restored or not. */
  userIds: ReadonlySet<string>;
  /** People this restore added: what `personCreating` made for them is new. */
  restoredPeople: ReadonlySet<string>;
  teamIds: ReadonlySet<string>;
  /** What the request may restore, as the admin API would let it. */
  may: { people: boolean; teams: boolean };
  /** Adds what it leaves out, and why, to what the restore answers. */
  skip: (reason: string) => void;
};

/**
 * An object to store, with its size and SHA-256 known up front: a module
 * that keeps files records the hash when it stores one (`backupObject`
 * hashes bytes already in memory). A stream goes to the bucket as it is
 * read, so a file need not fit the Worker's memory.
 */
export type BackupObjectInput = {
  body: ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>;
  size: number;
  /** Lowercase hex. */
  sha256: string;
};

/** One batch of a module's part of a snapshot. */
export type BackupSnapshot = {
  /** The snapshot's id, e.g. "2026-03-10T041700.000Z". */
  id: string;
  /** Where this batch starts: what the last one returned, null at first. */
  cursor: string | null;
  /**
   * Stores the object once under `objects/<sha256>.<extension>`, shared by
   * every snapshot that lists it, and resolves to that name, which a line
   * gives as `object`; objects no kept snapshot names are deleted. One
   * already stored isn't read again (its stream is cancelled). R2 checks
   * the bytes against `sha256` and `size`: a mismatch rejects, and nothing
   * is stored.
   */
  putObject: (
    object: BackupObjectInput,
    type: { extension: string; contentType: string }
  ) => Promise<string>;
  /**
   * Adds JSON lines to the files of `folder` (e.g. a mailbox's address) in
   * the module's part; a line's `object` names a stored object.
   */
  writeLines: (folder: string, lines: { object?: string }[]) => void;
  /** Records a problem, shown in Administration → Backups; the batch goes on. */
  error: (message: string) => void;
};

/**
 * The object a restored line names, streamed from the `import backup`
 * request. Core checks it on the way: the stream errors before its last
 * byte unless the bytes match `sha256` and `size`, so whatever reads it to
 * the end (R2's `put`, `new Response(body).arrayBuffer()`) fails instead of
 * keeping wrong bytes. Commit nothing from it before it has ended. It can be
 * read once; a module that answers without reading it may leave it.
 */
export type BackupRestoreObject = {
  /** Of a known length, so it can go to R2's `put` as it is. */
  body: ReadableStream<Uint8Array>;
  size: number;
  /** Lowercase hex, from the name the line gives. */
  sha256: string;
};

/** A line of the module's part, as `import backup` sends it back. */
export type BackupRestoreItem = {
  folder: string;
  line: unknown;
  object: BackupRestoreObject | null;
};

export type BackupRestoreResult =
  | { status: "restored" | "exists" }
  | { status: "skipped"; reason: string };

/** Consumes one batch of a queue. */
export type QueueConsumer = (
  batch: MessageBatch<unknown>,
  env: Env,
  ctx: ExecutionContext
) => Promise<void>;

/**
 * Registers an MCP tool if the request's token has `scope` (every one of
 * them for a list, one of them for `{ anyOf }`); see mcp/scoped-tools.ts. Tools are only ever
 * registered through it, so each declares the scope it needs.
 */
export type ScopedToolRegistrar = (
  scope: string | readonly string[] | { anyOf: readonly string[] }
) => McpServer["registerTool"];

/** Something a module's events are about, that people open one by one; see `WorkspaceModule.resources`. */
export type ModuleResource = {
  /** What the webhook editor calls them, e.g. "Mailboxes". */
  label: string;
  /**
   * The MCP subscription argument that narrows an event to some of them,
   * e.g. `mailboxes`: their ids; all the person can open when left out.
   */
  argument: { name: string; description: string };
  /** Who can open which: a table or view, and its resource and person columns. */
  access: {
    from: SQLiteTable | SQLiteView;
    resourceId: SQLiteColumn;
    userId: SQLiteColumn;
  };
  /**
   * Every one a webhook may be saved for, as the editor shows it. An
   * administrator may route any of them; a member those they can open.
   */
  list: (
    db: Database
  ) => Promise<{ id: string; label: string; description?: string }[]>;
};

/** Adds a module's tools to the MCP server of one request. */
export type McpToolRegistrar = (
  tool: ScopedToolRegistrar,
  input: { api: AccountApiClient; scopes: readonly string[] }
) => void;

let installed: readonly WorkspaceModule[] = [];

let permissions: readonly PermissionDefinition[] = corePermissions;
let teamPermissions: readonly TeamPermissionDefinition[] = [];
let installedResources: ReadonlyMap<string, InstalledResource> = new Map();
let adminSections: ReadonlySet<string> = new Set();

let webhookEvents: Readonly<Record<string, WebhookEventDeclaration>> =
  coreWebhookEvents;

/** An installed module's protected resource, with the scopes a token for it may carry. */
export type InstalledProtectedResource = ModuleProtectedResource & {
  scopes: readonly string[];
};

let protectedResources: readonly InstalledProtectedResource[] = [];

/** Lowercase path segments: one spelling, so a token's resource matches a single path. */
const protectedResourcePathPattern = /^(?:\/[a-z0-9][a-z0-9-]*)+$/u;

/** Whether one path is the other or under it, so their routes would overlap. */
function pathsOverlap(a: string, b: string) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * A module's protected resources, checked: each is its own, outside core's
 * routes and every other resource, and served by the module's `routes`;
 * else a token for it would reach another's routes or nothing at all.
 */
function moduleProtectedResources(
  module: WorkspaceModule,
  taken: readonly string[]
) {
  const resources = module.protectedResources ?? [];

  if (resources.length && !module.oauthScopes?.scopes.length) {
    throw new Error(
      `Module ${module.name} has protected resources but no OAuth scopes for them`
    );
  }

  const served = (module.routes?.routes ?? []).map((route) => route.path);
  const paths = [...taken];

  return resources.map(({ path, name }) => {
    if (!protectedResourcePathPattern.test(path)) {
      throw new Error(
        `Protected resource ${path} of module ${module.name} must be a lowercase path such as /dav`
      );
    }

    const clash = [...Object.values(CORE_PATHS), ...paths].find((other) =>
      pathsOverlap(path, other)
    );

    if (clash) {
      throw new Error(
        `Protected resource ${path} of module ${module.name} overlaps ${clash}`
      );
    }

    if (
      !served.some((route) => route === path || route.startsWith(`${path}/`))
    ) {
      throw new Error(
        `Module ${module.name} serves no route at its protected resource ${path}`
      );
    }

    paths.push(path);

    return {
      path,
      name,
      scopes: (module.oauthScopes?.scopes ?? []).map((scope) => scope.id),
    } satisfies InstalledProtectedResource;
  });
}

export function installModules(modules: readonly WorkspaceModule[]) {
  const names = new Set<string>();

  const permissionIds = new Set<string>(
    corePermissions.map((permission) => permission.id)
  );

  const teamPermissionIds = new Set<string>();
  const resourceKinds = new Map<string, InstalledResource>();

  const scopes = new Set<string>([
    ...corePermissions.map((permission) => permission.scope),
    ...coreScopeIds(),
  ]);

  const addScope = (scope: string, module: string) => {
    if (!workspaceScopePattern.test(scope) || scopes.has(scope)) {
      throw new Error(
        `Scope ${scope} of module ${module} is invalid or already defined`
      );
    }

    scopes.add(scope);
  };

  const events = new Set(Object.keys(coreWebhookEvents));
  const sourceKinds = new Set(["data"]);
  // A batch goes to the one consumer of its queue's role, and a message to
  // the one mail handler: a second would never run.
  const queueRoles = new Set<string>(Object.values(coreQueueRoles));
  let mailHandler: string | undefined;
  const resources: InstalledProtectedResource[] = [];

  for (const module of modules) {
    if (names.has(module.name)) {
      throw new Error(`Module ${module.name} is listed twice`);
    }

    for (const event of Object.keys(module.webhookEvents ?? {})) {
      if (!webhookEventPattern.test(event) || events.has(event)) {
        throw new Error(
          `Webhook event ${event} of module ${module.name} is invalid or already defined`
        );
      }

      events.add(event);
    }

    for (const [kind, resource] of Object.entries(module.resources ?? {})) {
      if (resourceKinds.has(kind)) {
        throw new Error(
          `Resource ${kind} of module ${module.name} is already defined`
        );
      }

      resourceKinds.set(kind, { ...resource, kind });
    }

    for (const event of Object.keys(module.mcpEvents ?? {})) {
      if (!Object.hasOwn(module.webhookEvents ?? {}, event)) {
        throw new Error(
          `Module ${module.name} offers ${event} to MCP clients, which it does not send`
        );
      }
    }

    for (const kind of Object.keys(module.webhookSources ?? {})) {
      if (sourceKinds.has(kind)) {
        throw new Error(
          `Webhook source ${kind} of module ${module.name} is already defined`
        );
      }

      sourceKinds.add(kind);
    }

    names.add(module.name);

    if (module.email) {
      if (mailHandler) {
        throw new Error(
          `Modules ${mailHandler} and ${module.name} both handle incoming mail`
        );
      }

      mailHandler = module.name;
    }

    for (const role of Object.keys(module.queues ?? {})) {
      if (queueRoles.has(role)) {
        throw new Error(
          `Queue role ${role} of module ${module.name} is already consumed`
        );
      }

      queueRoles.add(role);
    }

    for (const permission of module.permissions ?? []) {
      if (permissionIds.has(permission.id)) {
        throw new Error(
          `Permission ${permission.id} of module ${module.name} is already defined`
        );
      }

      permissionIds.add(permission.id);
      addScope(permission.scope, module.name);
    }

    for (const permission of module.teamPermissions ?? []) {
      if (teamPermissionIds.has(permission.id)) {
        throw new Error(
          `Team permission ${permission.id} of module ${module.name} is already defined`
        );
      }

      teamPermissionIds.add(permission.id);
    }

    for (const scope of module.oauthScopes?.scopes ?? []) {
      addScope(scope.id, module.name);
    }

    resources.push(
      ...moduleProtectedResources(
        module,
        resources.map((resource) => resource.path)
      )
    );
  }

  for (const module of modules) {
    for (const [event, declaration] of Object.entries(
      module.webhookEvents ?? {}
    )) {
      if (
        declaration.resource !== undefined &&
        !resourceKinds.has(declaration.resource)
      ) {
        throw new Error(
          `Webhook event ${event} of module ${module.name} is about ${declaration.resource}, which no module defines`
        );
      }
    }

    for (const event of Object.keys(module.on ?? {})) {
      if (!events.has(event)) {
        throw new Error(
          `Module ${module.name} handles ${event}, which no module sends`
        );
      }
    }
  }

  installed = modules;
  protectedResources = resources;
  webhookEvents = mergeWebhookEvents(modules);
  permissions = [
    ...corePermissions,
    ...modules.flatMap((module) => module.permissions ?? []),
  ];
  teamPermissions = modules.flatMap((module) => module.teamPermissions ?? []);
  installedResources = resourceKinds;
  adminSections = new Set(
    modules.flatMap((module) =>
      (module.accountApi?.routes ?? []).flatMap((route) => {
        const [, prefix, section] = route.path.split("/");

        return prefix === "admin" &&
          section &&
          section !== "*" &&
          !section.startsWith(":")
          ? [section]
          : [];
      })
    )
  );
}

/** Every permission in this workspace: core's, then the installed modules'. */
export function workspacePermissions() {
  return permissions;
}

/** What the installed modules let team members do, in their order. */
export function workspaceTeamPermissions() {
  return teamPermissions;
}

/** Every team permission's id: what a new member and everyone on an everyone team hold. */
export function allTeamPermissionIds() {
  return teamPermissions.map((permission) => permission.id);
}

/**
 * First path segments under /api/admin that installed modules serve; the
 * modules authorize those requests themselves.
 */
export function moduleAdminSections() {
  return adminSections;
}

export function workspaceModules() {
  return installed;
}

/** The installed modules' protected resources, in install order. */
export function workspaceProtectedResources() {
  return protectedResources;
}

/** The installed protected resource at `path`, if any. */
export function protectedResourceAt(path: string) {
  return protectedResources.find((resource) => resource.path === path);
}

/** Every webhook event this workspace sends: the modules', then core's. */
export function workspaceWebhookEvents() {
  return webhookEvents;
}

/** An installed module's resource, with its kind. */
export type InstalledResource = ModuleResource & { kind: string };

/** The resource `event` is about (`WebhookEventDeclaration.resource`), if any. */
export function eventResource(event: string) {
  const kind = webhookEvents[event]?.resource;

  return kind === undefined ? undefined : installedResources.get(kind);
}

/** Every installed module's resources. */
export function workspaceResources() {
  return [...installedResources.values()];
}

/** A resource kind of an installed module. */
export function workspaceResource(kind: string) {
  return installedResources.get(kind);
}

type ModuleHooks = NonNullable<WorkspaceModule["hooks"]>;

/** Hooks that hand core D1 statements to run in its own batch. */
type StatementHook = {
  [K in keyof ModuleHooks]-?: ReturnType<
    NonNullable<ModuleHooks[K]>
  > extends BatchStatement[]
    ? K
    : never;
}[keyof ModuleHooks];

/**
 * Runs every installed module's `hook`, in install order. A failing hook
 * doesn't keep the later modules' from running: once all ran, the failures
 * are thrown together as an AggregateError.
 */
export async function runModuleHooks<
  K extends Exclude<keyof ModuleHooks, StatementHook>,
>(hook: K, ...args: Parameters<NonNullable<ModuleHooks[K]>>) {
  const failures: unknown[] = [];

  for (const module of installed) {
    // SAFETY: `hooks[hook]` is the hook named K, whose parameters are `args`;
    // TypeScript cannot call a generic K's member without widening it.
    const run = module.hooks?.[hook] as
      | ((...input: typeof args) => Promise<void>)
      | undefined;

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- hooks run in install order
      if (run) await run(...args);
    } catch (error) {
      failures.push(
        new Error(`Module ${module.name}'s ${hook} hook failed`, {
          cause: error,
        })
      );
    }
  }

  if (failures.length) {
    throw new AggregateError(
      failures,
      failures.length === 1
        ? `A module's ${hook} hook failed`
        : `${failures.length} modules' ${hook} hooks failed`
    );
  }
}

/**
 * Every installed module's statements for `hook`, in install order, for
 * the caller to put in the same D1 batch as its own change.
 */
export function moduleHookStatements<K extends StatementHook>(
  hook: K,
  ...args: Parameters<NonNullable<ModuleHooks[K]>>
) {
  return installed.flatMap((module) => {
    // SAFETY: as in runModuleHooks; a statement hook returns its statements.
    const statements = module.hooks?.[hook] as
      | ((...input: typeof args) => BatchStatement[])
      | undefined;

    return statements ? statements(...args) : [];
  });
}
