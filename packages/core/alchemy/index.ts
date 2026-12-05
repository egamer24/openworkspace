/* oxlint-disable oxc/no-barrel-file -- the package's public Alchemy entry point */
import { join, resolve } from "node:path";

import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext, dotAlchemyDirectory } from "alchemy/AlchemyContext";
import * as Output from "alchemy/Output";
import { Stack } from "alchemy/Stack";
import { Stage } from "alchemy/Stage";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { CORE_CRON, isCronSchedule } from "../shared/crons.ts";
import { coreWorkerFirst, workerFirstPatterns } from "../shared/paths.ts";
import { coreQueueRoles } from "../shared/queues.ts";
import { workspaceConfigSchema } from "../worker/config/schema.ts";
import type {
  WorkspaceConfig,
  WorkspaceConfigInput,
} from "../worker/config/schema.ts";
import {
  RATE_LIMIT_PERIOD_SECONDS,
  rateLimitBindings,
} from "../worker/lib/rate-limit-bindings.ts";
import type { RateLimitBinding } from "../worker/lib/rate-limit-bindings.ts";
import { buildClient } from "./client.ts";
import type { WorkspaceModuleClient } from "./client.ts";
import { WorkspaceDeclarations } from "./declarations.ts";
import { coreClasses, workerEntrySource, writeWorkerEntry } from "./entry.ts";
import type { WorkspaceServerEntry } from "./entry.ts";
import {
  keyProviders,
  OidcSigningKey,
  SigningCertificate,
  VapidKeys,
  DeployKey,
  SessionKey,
} from "./keys.ts";
import {
  migrationHistories,
  seedHashes,
  WorkspaceMigrations,
} from "./migrations.ts";
import { workspaceOrigin } from "./origin.ts";
import { ssoProviders, workspaceEndpoints } from "./sso.ts";
import { tagRecordProviders } from "./tag-records.ts";
import { teamProviders } from "./teams.ts";
import { webhookProviders } from "./webhooks.ts";

export type { WorkspaceModuleClient } from "./client.ts";

export type { Json, WorkspaceServerEntry } from "./entry.ts";

export type { WorkspaceConfig } from "../worker/config/schema.ts";

export * from "./keys.ts";

export * from "./sso.ts";

export * from "./tag-records.ts";

export * from "./teams.ts";

export * from "./webhooks.ts";

/** The package root, one up from alchemy/. */
const packageDir = resolve(import.meta.dirname, "..");

/** A queue the workspace Worker consumes. */
export type WorkspaceQueueConsumer = {
  /** Logical id of the `Consumer` resource. */
  id: string;
  /**
   * What the queue is for, e.g. "office-previews": the key of the module's
   * consumer in its `queues`. The Worker gets each role's deployed queue
   * name (`QUEUE_NAMES`) and hands a batch to the consumer of its role.
   */
  role: string;
  queue: Effect.Effect<Cloudflare.Queues.Queue, never, Cloudflare.Providers>;
  settings: Cloudflare.Queues.ConsumerSettings;
};

/** A module's Worker bindings, or an Effect that declares their resources. */
export type ModuleEnv =
  | Cloudflare.WorkerBindingProps
  | Effect.Effect<Cloudflare.WorkerBindingProps, unknown, unknown>;

/** What a module adds to the workspace: its Worker code, browser app part, and Cloudflare resources. */
export type WorkspaceModuleInfra = {
  name: string;
  /**
   * The module's Worker code: `entry` exports a factory that returns its
   * `WorkspaceModule` (e.g. `email()`), and the classes its bindings name.
   * The generated Worker entry passes the factory's result to
   * `createWorkspace` and re-exports the classes.
   */
  server?: WorkspaceServerEntry;
  /**
   * Prefixes outside core's (/api, /mcp, /oauth, ...) the module's routes
   * serve, e.g. `["/jmap"]`: each, and everything under it, runs on the
   * Worker before static assets.
   */
  routes?: string[];
  /**
   * Directory of the module's D1 migrations: their own history, recorded in
   * `__alchemy_migrations_<name>`, applied after core's.
   */
  migrations?: string;
  /** The module's part of the browser app, built into it on every deploy. */
  client?: WorkspaceModuleClient;
  /**
   * Worker bindings: resources, values, or secrets; an Effect when they come
   * from resources. A function gets the origin the app is served on
   * (`https://<hostname>`; `http://<hostname>` under `alchemy dev`), e.g.
   * for a bucket's CORS.
   */
  env?: ModuleEnv | ((workspace: { origin: string }) => ModuleEnv);
  /**
   * AI features the module offers, by name, with what each does, e.g.
   * `{ translation: "Translating messages and attachments on request" }`.
   * `OpenWorkspace`'s `ai.features` turns them on; the module asks for one
   * with `aiModel(env, name)`. Names are unique across the workspace.
   */
  aiFeatures?: Record<string, string>;
  /** Names of optional secrets the module reads, bound when set. */
  secrets?: string[];
  /** Queues the Worker consumes. */
  consumers?: WorkspaceQueueConsumer[];
  /**
   * Cron schedules of the module's own, e.g. `"0 3 * * *"`: five fields,
   * single-spaced. Its `WorkspaceModule.scheduled` runs for each and for
   * core's hourly one; `controller.cron` says which. They become Cron
   * Triggers of the Worker, shared with core and other modules: Cloudflare
   * allows few (`MAX_CRON_TRIGGERS`).
   */
  crons?: string[];
  /**
   * What of the workspace's domains (`config.domains`) the module serves:
   * `hostnames` attach to the Worker as custom domains, e.g.
   * `mta-sts.<domain>`; `paths` route one path of each domain to it, e.g.
   * `/.well-known/jmap`, the site there untouched (the domain must be
   * proxied by Cloudflare). Only on a deploy: `alchemy dev` has no domains.
   */
  onDomains?: (config: WorkspaceConfig) => {
    hostnames?: string[];
    paths?: string[];
  };
  /** Runs once the Worker exists: mail routing and so on. */
  afterWorker?: (input: {
    /** The deployed script's name, as Alchemy's resource output. */
    workerName: Cloudflare.Worker["workerName"];
    /**
     * The workspace's validated settings from `OpenWorkspace`'s props, as
     * the Worker reads them: `domains` (normalized, primary first) and `ai`.
     */
    config: WorkspaceConfig;
  }) => Effect.Effect<unknown, unknown, unknown>;
};

/** An `OidcClient`, `SamlApp` or `Webhook`: what the Worker stores for it, as a secret. */
type DeclaredResource = {
  declaration: Output.Output<Redacted.Redacted<string>>;
};

export type OpenWorkspaceProps = {
  /**
   * Hostname the app is served on (its custom domain), in a zone of this
   * account, e.g. `"workspace.example.com"`. The app's origin is
   * `https://<hostname>`: the OIDC issuer, the SAML IdP, and the passkeys'
   * relying party. Under `alchemy dev` (local dev and test stacks) it is the
   * host the local Worker is reached on instead, e.g. `"localhost:5173"`,
   * served over http with no custom domain.
   */
  hostname: string;
  /**
   * The workspace's domains, primary first, at least one. The only list of
   * them: everyone signs in with an address on one, and every new address
   * must be on one; addresses on a domain dropped from it keep working, but
   * no new one is created there (docs/configuration.md). Modules get them
   * too (`afterWorker`'s `config`): `Email()` sets up Email Routing and
   * Email Sending for each.
   */
  domains: [string, ...string[]];
  /**
   * AI providers and the features that use them. Secrets never go here:
   * a provider names the Worker secret that holds its key (`apiKeyEnv`).
   */
  ai?: WorkspaceConfigInput["ai"];
  /**
   * Daily snapshots of the workspace to an R2 bucket of its own, which the
   * deploy creates: `{}` keeps the newest of the last 14 days and of the
   * last 8 weeks (`keepDays`, `keepWeeks`). Off without it
   * (docs/configuration.md#backups).
   */
  backups?: WorkspaceConfigInput["backups"];
  /**
   * How people sign in. `passkeys: "device-bound"` accepts only new passkeys
   * that stay on one device, such as a security key, and refuses synced
   * ones (iCloud Keychain, Google Password Manager, password managers).
   * Passkeys added before keep working.
   */
  signIn?: WorkspaceConfigInput["signIn"];
  /**
   * Answers WebFinger at `https://<domain>/.well-known/webfinger` on each of
   * `domains`, with this workspace as the OIDC issuer, for apps that find
   * who signs someone in from their address (Tailscale). The deploy routes
   * only that path of each domain to the Worker; the site there is
   * untouched, but the domain must be proxied by Cloudflare.
   */
  webfinger?: boolean;
  /** Module infrastructure, e.g. `Email()`. */
  modules?: WorkspaceModuleInfra[];
  /**
   * Single sign-on apps (`OidcClient` / `SamlApp` resources), their SCIM
   * provisioning included; read-only in the admin UI.
   */
  apps?: DeclaredResource[];
  /** Webhook endpoints (`Webhook` resources); read-only in the admin UI. */
  webhooks?: DeclaredResource[];
  /**
   * Teams (`Team` resources): their name, handle and description, which
   * are read-only in the admin UI; people are put on them there. Applied
   * before `apps`, so an app's `access` may name them.
   */
  teams?: DeclaredResource[];
  /**
   * The contact push services see for the workspace's push notifications,
   * `mailto:` or `https:`; the app's URL when left out.
   */
  pushContact?: string;
  /** Extra Worker bindings or variables. */
  env?: Cloudflare.WorkerBindingProps;
  /**
   * Local development and tests only: turns on the demo sign-in, which
   * answers only on localhost or 127.0.0.1 (`ALLOW_MOCK_AUTH`).
   */
  mockAuth?: boolean;
  /**
   * SQL files run on D1 after the migrations, core's and the modules', e.g.
   * demo data: all of them again whenever one of them or a migration
   * changes, so their statements must be safe to repeat (`INSERT OR IGNORE`).
   */
  seed?: string[];
  /** Local dev server settings for `alchemy dev`. */
  dev?: { host?: string; port?: number };
  /**
   * For test Workers only: `server.entry` exports a function that takes the
   * workspace's handlers (and `server.options`) and returns the Worker's,
   * e.g. with test routes in front. Its `classes` take the place of the
   * modules' classes of the same name.
   */
  wrap?: { server: WorkspaceServerEntry };
};

/**
 * Where a deployment keeps what it generates (the Worker entry and the
 * browser app): under Alchemy's runtime directory, next to its state
 * and local data, by stack and stage.
 */
const workDir = Effect.gen(function* () {
  const dotAlchemy = yield* dotAlchemyDirectory;
  const stack = yield* Stack;
  const stage = yield* Stage;

  return resolve(dotAlchemy, "openworkspace", stack.name, stage);
});

/** The values of `outputs`, in order, once all resolve. */
function allOutputs<Value>(outputs: Output.Output<Value>[]) {
  // SAFETY: Output.all resolves to the array of its arguments' values; its
  // type for a spread array (rather than a tuple) names one element's type.
  return Output.all(...outputs) as Output.Output<Value[]>;
}

/** Resources' secret declarations as one secret JSON array, for a binding. */
function secretList(items: DeclaredResource[]) {
  if (!items.length) return Redacted.make("[]");

  return Output.map(
    allOutputs(items.map((item) => item.declaration)),
    (list: Redacted.Redacted<string>[]) =>
      Redacted.make(`[${list.map((item) => Redacted.value(item)).join(",")}]`)
  );
}

/**
 * The secrets the workspace's AI providers read, each named by its
 * provider's `apiKeyEnv`, read from the environment (or `.env`) at deploy
 * time. One that is not set fails the deploy. Signing keys are not among
 * them: Alchemy mints those (see `keys.ts`).
 */
const readAiSecrets = (config: WorkspaceConfig) =>
  Effect.gen(function* () {
    const bound: Record<string, Redacted.Redacted<string>> = {};

    for (const [name, provider] of Object.entries(config.ai.providers)) {
      if (provider.type === "cloudflare" || !provider.apiKeyEnv) continue;
      const value = yield* Config.option(Config.Redacted(provider.apiKeyEnv));

      if (Option.isNone(value) || !Redacted.value(value.value)) {
        return yield* Effect.die(
          new Error(
            `The ${name} AI provider reads its key from ${provider.apiKeyEnv} (ai.providers.${name}.apiKeyEnv); ` +
              `set ${provider.apiKeyEnv} in the environment or .env before deploying`
          )
        );
      }

      bound[provider.apiKeyEnv] = value.value;
    }

    return bound;
  });

/** Optional secrets modules read, bound when set in the environment (or `.env`). */
const readOptionalSecrets = (names: string[]) =>
  Effect.gen(function* () {
    const bound: Record<string, Redacted.Redacted<string>> = {};

    for (const name of names) {
      const value = yield* Config.option(Config.Redacted(name));

      if (Option.isSome(value)) bound[name] = value.value;
    }

    return bound;
  });

/**
 * Cloudflare's providers plus those for the workspace's signing keys; pass
 * as the stack's `providers`.
 */
export const providers = () =>
  Layer.mergeAll(
    keyProviders(),
    ssoProviders(),
    webhookProviders(),
    teamProviders(),
    // Writes DNS through the same Cloudflare API as Cloudflare's own.
    tagRecordProviders()
  ).pipe(Layer.provideMerge(Cloudflare.providers()));

/** The Rate Limiting bindings, from their one declaration (worker/lib/rate-limit-bindings.ts). */
const rateLimit = (name: RateLimitBinding) => {
  const { limit, namespaceId } = rateLimitBindings[name];

  return Cloudflare.RateLimit(name, {
    namespaceId,
    simple: { limit, period: RATE_LIMIT_PERIOD_SECONDS },
  });
};

const rateLimitEnv = () =>
  ({
    RATE_LIMIT_10: rateLimit("RATE_LIMIT_10"),
    RATE_LIMIT_20: rateLimit("RATE_LIMIT_20"),
    RATE_LIMIT_30: rateLimit("RATE_LIMIT_30"),
    RATE_LIMIT_60: rateLimit("RATE_LIMIT_60"),
    RATE_LIMIT_120: rateLimit("RATE_LIMIT_120"),
  }) satisfies Record<RateLimitBinding, ReturnType<typeof rateLimit>>;

/** Whether this is `alchemy dev`: the dev, stack-test and e2e stacks, on the local runtime. */
const isDev = Effect.map(
  Effect.serviceOption(AlchemyContext),
  (alchemy) => Option.isSome(alchemy) && alchemy.value.dev
);

/**
 * The local runtime's endpoints (`/cdn-cgi/local/…`, e.g. a bucket's S3 API
 * for presigned URLs) sit behind its static assets router, which would
 * answer them with the browser app. Under `alchemy dev` they go to the
 * Worker's side, where the runtime serves them before the Worker.
 */
const localEndpointsFirst = Effect.map(isDev, (dev) =>
  dev ? workerFirstPatterns("/cdn-cgi/local") : []
);

/** Plain-text variables only some workspaces set. */
type OptionalVariables = {
  ALLOW_MOCK_AUTH?: string;
  /** `pushContact`; without it the Worker gives push services the app's URL. */
  VAPID_SUBJECT?: string;
};

/** The backup bucket, bound only with `backups`. */
type BackupEnv = {
  BACKUP_STORAGE?: ReturnType<typeof Cloudflare.R2.Bucket>;
};

type WorkersAiEnv = { AI?: Cloudflare.Workers.AIBinding };

/** The runtime every workspace Worker targets. */
const workerCompatibility = { date: "2026-07-21", flags: ["nodejs_compat"] };

/**
 * Core's and the modules' Worker bindings and queue consumers: everything
 * the Worker is bound to apart from its code, browser app, and secrets read
 * from the environment.
 */
const workspaceBindings = (
  props: Pick<
    OpenWorkspaceProps,
    | "hostname"
    | "apps"
    | "webhooks"
    | "seed"
    | "mockAuth"
    | "backups"
    | "pushContact"
    | "ai"
    | "teams"
  >,
  origin: string,
  modules: WorkspaceModuleInfra[]
) =>
  Effect.gen(function* () {
    const databaseProps: Cloudflare.D1.DatabaseProps = {
      // Reads in the Worker's per-request D1 sessions may use replicas near
      // the visitor (worker/lib/d1-session.ts); code without a session, and
      // every write, still reaches the primary.
      readReplication: { mode: "auto" },
    };

    const database = Cloudflare.D1.Database("Database", databaseProps);

    // Core's migrations and each module's, each its own history, then the
    // seed. The Action's body runs outside the stack, so it takes the
    // stack's context along.
    const migrated = yield* WorkspaceMigrations(yield* Effect.context<never>())(
      {
        databaseId: (yield* database).databaseId,
        histories: yield* migrationHistories(
          join(packageDir, "migrations"),
          modules
        ),
        seed: yield* seedHashes(
          (props.seed ?? []).map((file) => resolve(file))
        ),
        run: (yield* isDev) ? crypto.randomUUID() : undefined,
      }
    );

    const webhooks = Cloudflare.Queues.Queue("Webhooks", {});
    const identitySync = Cloudflare.Queues.Queue("IdentitySync", {});
    const webPush = Cloudflare.Queues.Queue("WebPush", {});
    // MCP clients' event webhooks, apart from WEBHOOKS: a slow endpoint a
    // member registered holds up only these.
    const mcpEvents = Cloudflare.Queues.Queue("McpEvents", {});

    const oidcKey = yield* OidcSigningKey("OidcSigningKey", {});
    const vapid = yield* VapidKeys("VapidKeys", {});
    const deploy = yield* DeployKey("DeployKey", {});
    const sessionKey = yield* SessionKey("SessionKey", {});

    const saml = yield* SigningCertificate("SamlSigningCertificate", {
      commonName: new URL(origin).hostname,
    });

    // Secret bindings: the declarations carry SCIM tokens and signing secrets.
    const ssoApps = secretList(props.apps ?? []);
    const declaredWebhooks = secretList(props.webhooks ?? []);
    const declaredTeams = secretList(props.teams ?? []);

    const moduleEnv: Cloudflare.WorkerBindingProps = {};
    // Which module declared each binding, so a second one fails the deploy.
    const bindingOwners = new Map<string, string>();

    for (const module of modules) {
      const declared =
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- picks the function form of a module's typed `env` option; nothing here is unparsed input
        typeof module.env === "function" ? module.env({ origin }) : module.env;

      const bindings = Effect.isEffect(declared)
        ? // SAFETY: a module's env Effect declares resources, which need
          // only the Cloudflare providers this stack runs with, and fails
          // only as a deploy does.
          yield* declared as Effect.Effect<Cloudflare.WorkerBindingProps>
        : declared;

      // A module may bind a name and read it as an optional secret too (a
      // value it mints when deployed, set by hand in dev): that's its own.
      for (const name of new Set([
        ...Object.keys(bindings ?? {}),
        ...(module.secrets ?? []),
      ])) {
        const owner = bindingOwners.get(name);

        if (owner !== undefined) {
          return yield* Effect.die(
            new Error(
              `Module ${module.name} binds ${name}, which module ${owner} binds`
            )
          );
        }

        bindingOwners.set(name, module.name);
      }

      Object.assign(moduleEnv, bindings);
    }

    const settings = { batchSize: 10, maxRetries: 5, maxWaitTimeMs: 2000 };

    const consumers: WorkspaceQueueConsumer[] = [
      {
        id: "WebhooksConsumer",
        role: coreQueueRoles.webhooks,
        queue: webhooks,
        settings,
      },
      {
        id: "IdentitySyncConsumer",
        role: coreQueueRoles.identitySync,
        queue: identitySync,
        settings,
      },
      {
        id: "WebPushConsumer",
        role: coreQueueRoles.webPush,
        queue: webPush,
        settings,
      },
      {
        id: "McpEventsConsumer",
        role: coreQueueRoles.mcpEvents,
        queue: mcpEvents,
        settings,
      },
      ...modules.flatMap((module) => module.consumers ?? []),
    ];

    const queueNames = new Map<string, Output.Output<string>>();

    for (const { role, queue } of consumers) {
      if (queueNames.has(role)) {
        return yield* Effect.die(new Error(`Two queues have the role ${role}`));
      }

      queueNames.set(role, (yield* queue).queueName);
    }

    const roles = [...queueNames.keys()];

    // Waits for the migrations too, so the Worker isn't deployed before
    // the schema its code reads.
    const queueNamesJson = Output.map(
      Output.all(allOutputs([...queueNames.values()]), migrated),
      ([names]: [string[], string]) =>
        JSON.stringify(
          Object.fromEntries(roles.map((role, index) => [role, names[index]]))
        )
    );

    const variables: OptionalVariables = {};

    // The demo sign-in, for localhost only (auth/mock.ts).
    if (props.mockAuth) variables.ALLOW_MOCK_AUTH = "true";

    if (props.pushContact) variables.VAPID_SUBJECT = props.pushContact;
    // A bucket of its own, so a mistake in another can't take the backups with it.
    const backup: BackupEnv = {};

    if (props.backups) {
      backup.BACKUP_STORAGE = Cloudflare.R2.Bucket("Backups", {});
    }

    // Workers AI only for a `cloudflare` provider: the binding always runs
    // remotely, even under `alchemy dev`, so without one local stacks need
    // no Cloudflare session.
    const workersAi: WorkersAiEnv = {};

    if (
      Object.values(props.ai?.providers ?? {}).some(
        (provider) => provider.type === "cloudflare"
      )
    ) {
      workersAi.AI = Cloudflare.Workers.AI();
    }

    // The Worker's `Env` is derived from this object (`CoreEnv`), so each
    // binding is declared here only.
    const env = {
      DB: database,
      ...workersAi,
      // Profile photos and the workspace logo as uploaded
      // (`avatars/<userId>/<id>`, `workspace/logo/<id>`); the Worker serves them.
      MEDIA: Cloudflare.R2.Bucket("Media", {}),
      ...backup,
      // Crops them to the sizes served, from the bytes read from MEDIA.
      IMAGES: Cloudflare.Images.Images("IMAGES"),
      WEBHOOKS: webhooks,
      // Passes over the event journal and POSTs for MCP clients' event webhooks (worker/events).
      MCP_EVENTS: mcpEvents,
      /** Wakes MCP clients' event streams when an event is journaled (worker/events/hub.ts). */
      EVENT_HUB: Cloudflare.DurableObject("EVENT_HUB", {
        className: coreClasses.EVENT_HUB,
      }),
      IDENTITY_SYNC: identitySync,
      // Push notifications to people's devices, one job per device (`sendPush`).
      WEB_PUSH: webPush,
      // Throttles, one binding per limit, shared by core and modules.
      ...rateLimitEnv(),
      /** The app's origin: what OIDC and SAML sign for, and the passkeys' relying party. */
      IDENTITY_PROVIDER_ORIGIN: origin,
      ...variables,
      OIDC_SIGNING_PRIVATE_JWK: oidcKey.privateJwk,
      SAML_SIGNING_PRIVATE_KEY: saml.privateKey,
      SAML_SIGNING_CERTIFICATE: saml.certificate,
      /** Web Push keys that identify the Worker to push services. */
      VAPID_PUBLIC_KEY: vapid.publicKey,
      VAPID_PRIVATE_KEY: vapid.privateKey,
      /** What the deploy proves itself with to apply the declarations below. */
      DEPLOY_KEY: deploy.key,
      /** Signs device-bound sessions' challenges and short cookies. */
      SESSION_KEY: sessionKey.key,
      /** Single sign-on apps declared in alchemy.run.ts, as JSON (shared/sso-declarations.ts). */
      SSO_APPS: ssoApps,
      /** Webhook endpoints declared in alchemy.run.ts, with their secrets, as JSON. */
      DECLARED_WEBHOOKS: declaredWebhooks,
      /** Teams declared in alchemy.run.ts, as JSON (shared/team-declarations.ts). */
      DECLARED_TEAMS: declaredTeams,
      /**
       * The deployed name of each queue the Worker consumes, by role (core's
       * and the modules'), as JSON. A batch is dispatched by the name it came from.
       */
      QUEUE_NAMES: queueNamesJson,
    };

    // A module's binding of a name core binds would replace core's, those
    // core binds only in some workspaces included.
    const optionalCoreBindings = new Set<string>([
      "BACKUP_STORAGE",
      "ALLOW_MOCK_AUTH",
      "VAPID_SUBJECT",
    ] satisfies (keyof BackupEnv | keyof OptionalVariables)[]);

    for (const [name, owner] of bindingOwners) {
      if (Object.hasOwn(env, name) || optionalCoreBindings.has(name)) {
        return yield* Effect.die(
          new Error(`Module ${owner} binds ${name}, which core binds`)
        );
      }
    }

    return { env, moduleEnv, consumers, samlCertificate: saml.certificate };
  });

/**
 * Each AI feature `ai.features` names is one a module offers, and offered
 * by one module only, so a typo or a removed module fails the deploy
 * instead of leaving the feature silently off.
 */
function checkAiFeatures(
  config: WorkspaceConfig,
  modules: readonly WorkspaceModuleInfra[]
) {
  const offeredBy = new Map<string, string>();

  for (const module of modules) {
    for (const feature of Object.keys(module.aiFeatures ?? {})) {
      const other = offeredBy.get(feature);

      if (other) {
        throw new Error(
          `Modules ${other} and ${module.name} both offer the AI feature ${feature}`
        );
      }

      offeredBy.set(feature, module.name);
    }
  }

  for (const feature of Object.keys(config.ai.features)) {
    if (!offeredBy.has(feature)) {
      throw new Error(
        `ai.features.${feature}: no module offers this feature${
          offeredBy.size
            ? ` (offered: ${[...offeredBy.keys()].join(", ")})`
            : ""
        }`
      );
    }
  }
}

/**
 * The workspace's configuration from these props: as written (for the
 * Worker entry, whose `createWorkspace` validates it again) and validated,
 * so a mistake fails the deploy.
 */
function workspaceConfig(props: OpenWorkspaceProps) {
  // The entry writes it as JSON, which leaves out an `ai` that is undefined.
  const input: WorkspaceConfigInput = {
    domains: props.domains,
    ai: props.ai,
    backups: props.backups,
    signIn: props.signIn,
    webfinger: props.webfinger,
  };

  const parsed = workspaceConfigSchema.safeParse(input);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");

    throw new Error(`OpenWorkspace options are invalid:\n${issues}`);
  }

  return { input, config: parsed.data };
}

/**
 * Cron Triggers per account on Workers Free
 * (https://developers.cloudflare.com/workers/platform/limits/; 1,000 on
 * Paid). A Worker can't have more on every plan, so a deploy asking for
 * more fails here rather than on some accounts only.
 */
export const MAX_CRON_TRIGGERS = 5;

/**
 * The Worker's Cron Triggers: core's hourly one, then each module's own
 * (`WorkspaceModuleInfra.crons`), once each.
 */
function workerCrons(modules: WorkspaceModuleInfra[]) {
  const crons = new Set([CORE_CRON]);

  for (const module of modules) {
    for (const cron of module.crons ?? []) {
      if (!isCronSchedule(cron)) {
        throw new Error(
          `Cron schedule "${cron}" of module ${module.name} is not five single-spaced fields, e.g. "*/5 * * * *"`
        );
      }

      if (!module.server) {
        throw new Error(
          `Module ${module.name} has cron schedules but no server to run them`
        );
      }

      crons.add(cron);
    }
  }

  if (crons.size > MAX_CRON_TRIGGERS) {
    throw new Error(
      `The Worker would have ${crons.size} Cron Triggers (core's hourly one and the modules' ${[
        ...crons,
      ]
        .slice(1)
        .join(", ")}); Cloudflare allows at most ${MAX_CRON_TRIGGERS}`
    );
  }

  return [...crons];
}

/**
 * The Worker entry for these props, written under Alchemy's directory: it
 * calls `createWorkspace` with the workspace's configuration and each
 * module's server factory.
 */
function workerEntry(
  dir: string,
  props: OpenWorkspaceProps,
  config: WorkspaceConfigInput,
  modules: WorkspaceModuleInfra[]
) {
  return writeWorkerEntry(
    dir,
    workerEntrySource({
      config,
      modules: modules.flatMap((module) =>
        module.server
          ? [
              {
                name: module.name,
                server: module.server,
                crons: module.crons ?? [],
              },
            ]
          : []
      ),
      wrap: props.wrap?.server,
    })
  );
}

/**
 * A workspace on Cloudflare: D1, the Worker with the browser app (built
 * from core's UI and the modules' client parts on every deploy),
 * core's queues, the hourly cron, and whatever each module adds. The
 * Worker's entry is generated from these props, so alchemy.run.ts is the
 * deployment's only code.
 *
 * ```ts
 * // alchemy.run.ts
 * export default Alchemy.Stack("Workspace", { providers: providers(), state: Cloudflare.state() },
 *   OpenWorkspace({ hostname: "mail.acme.com", domains: ["acme.com"], modules: [Email()] }));
 * ```
 *
 * Alchemy names every Cloudflare resource after the stack, the resource's
 * id, and the stage, with a random suffix (the Worker of stack `Workspace` on
 * stage `prod`: `workspace-workspace-prod-…`).
 */
export const OpenWorkspace = (props: OpenWorkspaceProps) =>
  deployWorkspace(props);

/**
 * What `OpenWorkspace` returns: where the workspace signs people in
 * (`WorkspaceEndpoints`), to hand to apps declared next to it, and the
 * Worker's URL and name.
 */
export type OpenWorkspaceOutputs = DeployedWorkspace;

type DeployedWorkspace = Effect.Success<ReturnType<typeof deployWorkspace>>;

/**
 * The Worker bindings core declares, as the Worker sees them: core's `Env`
 * (worker/bindings.d.ts) is this type. AI keys are read by name
 * (`apiKeyEnv`), and modules add their own.
 */
export type CoreEnv = Cloudflare.InferEnv<
  Effect.Success<ReturnType<typeof workspaceBindings>>["env"]
>;

const deployWorkspace = (props: OpenWorkspaceProps) =>
  Effect.gen(function* () {
    const modules = props.modules ?? [];
    const dir = yield* workDir;
    const { input, config } = yield* Effect.sync(() => workspaceConfig(props));
    yield* Effect.sync(() => checkAiFeatures(config, modules));
    const crons = yield* Effect.sync(() => workerCrons(modules));

    const main = yield* Effect.sync(() =>
      workerEntry(dir, props, input, modules)
    );

    const clientDir = yield* Effect.promise(() =>
      buildClient({
        modules: modules.flatMap((module) =>
          module.client ? [module.client] : []
        ),
        outDir: join(dir, "client"),
      })
    );

    const dev = yield* isDev;

    const origin = yield* Effect.sync(() =>
      workspaceOrigin(props.hostname, dev, props.dev)
    );

    const { env, moduleEnv, consumers, samlCertificate } =
      yield* workspaceBindings(props, origin, modules);

    const secrets = {
      ...(yield* readAiSecrets(config)),
      ...(yield* readOptionalSecrets(
        modules.flatMap((module) => module.secrets ?? [])
      )),
    };

    const workerProps: Cloudflare.WorkerProps<Cloudflare.WorkerBindingProps> = {
      main,
      compatibility: workerCompatibility,
      crons,
      assets: {
        // No single-page-application fallback: with runWorkerFirst as a list,
        // Cloudflare would answer every missing file with index.html, even a
        // script an older build named, and _headers makes /assets/* immutable.
        // The Worker serves index.html to page loads instead (workspace.ts).
        directory: clientDir,
        runWorkerFirst: [
          ...coreWorkerFirst,
          ...modules.flatMap((module) =>
            (module.routes ?? []).flatMap(workerFirstPatterns)
          ),
          ...(yield* localEndpointsFirst),
        ],
      },
      observability: { enabled: true },
      env: { ...env, ...moduleEnv, ...secrets, ...props.env },
    };

    // The custom domain, and what of the workspace's domains it serves;
    // the local runtime has none and serves `dev` instead.
    if (!dev) {
      const { hostname } = new URL(origin);

      const served = [
        { paths: props.webfinger ? ["/.well-known/webfinger"] : [] },
        ...modules.map((module) => module.onDomains?.(config) ?? {}),
      ];

      const aliases = served.flatMap((part) => part.hostnames ?? []);

      workerProps.domain = aliases.length
        ? { name: hostname, aliases }
        : hostname;

      // One path of each domain, the site there untouched.
      const routes = config.domains
        .filter((domain) => domain !== hostname)
        .flatMap((domain) =>
          served.flatMap((part) =>
            (part.paths ?? []).map((path) => ({ pattern: `${domain}${path}*` }))
          )
        );

      if (routes.length) workerProps.routes = routes;
    }

    if (props.dev) workerProps.dev = { ...props.dev, strictPort: true };
    const worker = yield* Cloudflare.Worker("Workspace", workerProps);

    for (const { id, queue, settings } of consumers) {
      const { queueId } = yield* queue;
      yield* Cloudflare.Queues.Consumer(id, {
        queueId,
        scriptName: worker.workerName,
        settings,
      });
    }

    // The SSO apps and webhooks declared here, applied by the live Worker.
    yield* WorkspaceDeclarations({
      url: worker.url,
      key: env.DEPLOY_KEY,
      teams: env.DECLARED_TEAMS,
      apps: env.SSO_APPS,
      webhooks: env.DECLARED_WEBHOOKS,
    });

    for (const module of modules) {
      if (module.afterWorker) {
        // SAFETY: a module's afterWorker declares resources, which need only
        // the Cloudflare providers this stack runs with, and fails only as a
        // deploy does.
        yield* module.afterWorker({
          workerName: worker.workerName,
          config,
        }) as Effect.Effect<unknown>;
      }
    }

    return {
      ...workspaceEndpoints(origin, samlCertificate),
      workerUrl: worker.url,
      workerName: worker.workerName,
    };
  });
