import { Hono } from "hono";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { timing } from "hono/timing";
import { z } from "zod";

import { CORE_CRON } from "../shared/crons";
import { CORE_PATHS } from "../shared/paths";
import { coreQueueRoles } from "../shared/queues";
import type { CoreQueueRole } from "../shared/queues";
import { coreAccountApi, accountApi, resetAccountApi } from "./account-api";
import { avatarRoutes } from "./auth/avatar";
import { verifySameOrigin } from "./auth/middleware";
import { mockAuthRoutes } from "./auth/mock";
import { authRoutes } from "./auth/routes";
import { runBackupTick } from "./backups/job";
import { bootstrapRoutes } from "./bootstrap";
import { configureWorkspace } from "./config";
import { workspaceDomains } from "./config/domains";
import type { WorkspaceConfigInput } from "./config/schema";
import { createDb } from "./db/client";
import { deployRoutes } from "./deploy-routes";
import type { AppEnv } from "./env";
import { cleanupEventJournal } from "./events/journal";
import { consumeMcpEvents } from "./events/queue";
import {
  cleanupEventSubscriptions,
  pumpAllSubscriptions,
  queueStrandedDeliveries,
} from "./events/subscriptions";
import { consumeIdentitySync, scheduledIdentitySync } from "./identity-sync";
import {
  requestD1Session,
  withBookmark,
  withD1Session,
} from "./lib/d1-session";
import { apiError } from "./lib/http";
import { mcpRoutes, serveMcp } from "./mcp/routes";
import { installModules, workspaceModules } from "./modules";
import type { QueueConsumer, WorkspaceModule } from "./modules";
import {
  oidcConsentRoutes,
  oidcLoginRoutes,
  oidcLogoutRoutes,
  oidcRoutes,
  wellKnownRoutes,
} from "./oidc/routes";
import { cleanupExpiredOidcArtifacts } from "./oidc/service";
import { consumeWebPush } from "./push/delivery";
import { pushRoutes } from "./push/routes";
import { samlLoginRoutes, samlRoutes } from "./saml/routes";
import { consumeWebhooks } from "./webhooks/delivery";
import { logoRoutes, webManifest } from "./workspace-branding";

export type WorkspaceOptions = WorkspaceConfigInput & {
  /** Modules such as `email()`, in the order their routes are tried. */
  modules?: WorkspaceModule[];
  /**
   * Each module's own cron schedules, by its name, as its
   * `WorkspaceModuleInfra.crons` declares them (the generated entry passes
   * them). A module's `scheduled` runs for core's hourly cron and these.
   */
  crons?: Record<string, string[]>;
};

/**
 * A page load of the browser app's own routes gets its index.html; anything
 * else missing is a 404, a file under /assets/ included, so a browser never
 * keeps index.html as a script for a year.
 */
function notFound(c: Context<AppEnv>) {
  const { pathname } = new URL(c.req.url);

  if (
    (c.req.method === "GET" || c.req.method === "HEAD") &&
    !pathname.startsWith("/assets/") &&
    c.req.header("accept")?.includes("text/html")
  ) {
    return c.env.ASSETS.fetch(new Request(new URL("/", c.req.url), c.req.raw));
  }

  return c.json(
    { ok: false as const, error: { code: "NOT_FOUND", message: "Not found" } },
    404
  );
}

/**
 * A request to a host a module attached besides the workspace's own, such
 * as `mta-sts.<domain>`, for anything but `/.well-known/`: that host serves
 * only what it was attached for, not a second copy of the workspace. The
 * static files (`/`, `/assets/`) are served before the Worker runs, so the
 * app's page loads there, but nothing it asks the Worker for answers.
 */
function offHost(request: Request, env: AppEnv["Bindings"]) {
  const { hostname, pathname } = new URL(request.url);

  if (pathname.startsWith("/.well-known/")) return false;

  const own = URL.parse(env.IDENTITY_PROVIDER_ORIGIN.trim())?.hostname;

  return (
    hostname !== own &&
    workspaceDomains().some((domain) => hostname.endsWith(`.${domain}`))
  );
}

/** Core's routes; the browser's typed client is built from these. */
export const coreApp = new Hono<AppEnv>()
  .use("/api/*", verifySameOrigin)
  .get("/api/health", (c) => c.json({ ok: true as const }))
  .get("/api/modules", (c) =>
    c.json({
      ok: true as const,
      modules: workspaceModules().map((module) => module.name),
    })
  )
  .route("/api/bootstrap", bootstrapRoutes)
  .route("/api/deploy", deployRoutes)
  .route("/api/workspace-logo", logoRoutes)
  .route("/api/avatars", avatarRoutes)
  .route("/api/push", pushRoutes)
  .get(CORE_PATHS.webManifest, webManifest)
  .route("/api/auth", authRoutes)
  .route("/api/auth/mock", mockAuthRoutes)
  .route("/api/oidc/consent", oidcConsentRoutes)
  .route("/api/oidc/login", oidcLoginRoutes)
  .route("/api/oidc/logout", oidcLogoutRoutes)
  .route("/api/saml/login", samlLoginRoutes)
  .route("/api", coreAccountApi)
  .route(CORE_PATHS.mcp, mcpRoutes)
  .all(`${CORE_PATHS.mcp}/`, serveMcp)
  .route(CORE_PATHS.wellKnown, wellKnownRoutes)
  .route(CORE_PATHS.oauth, oidcRoutes)
  .route(CORE_PATHS.saml, samlRoutes);

export type AppType = typeof coreApp;

/** Core's queue consumers by role; `QUEUE_NAMES` maps each role to its queue. */
const coreQueues = new Map<string, QueueConsumer>([
  [coreQueueRoles.webhooks, (batch, env) => consumeWebhooks(batch, env)],
  [
    coreQueueRoles.identitySync,
    (batch, env) => consumeIdentitySync(batch, env),
  ],
  [coreQueueRoles.webPush, (batch, env) => consumeWebPush(batch, env)],
  [coreQueueRoles.mcpEvents, (batch, env) => consumeMcpEvents(batch, env)],
] satisfies [CoreQueueRole, QueueConsumer][]);

/** `QUEUE_NAMES`: each queue role's deployed queue name. */
const queueNamesSchema = z.record(z.string(), z.string());

/** The role of the queue a batch came from, by its deployed name. */
function queueRole(env: Env, queue: string) {
  const names = queueNamesSchema.parse(JSON.parse(env.QUEUE_NAMES));

  return Object.keys(names).find((role) => names[role] === queue);
}

/**
 * The Worker for a workspace. Deployments don't call it themselves: the
 * Worker entry `OpenWorkspace` generates (alchemy/entry.ts) calls it once
 * with the workspace's settings from alchemy.run.ts and each module's
 * server factory, and exports the result as default:
 *
 * ```ts
 * export default createWorkspace({ domains: ["example.com"], modules: [email()] });
 * ```
 */
export function createWorkspace(options: WorkspaceOptions) {
  const { modules = [], crons = {}, ...config } = options;
  configureWorkspace(config);
  installModules(modules);

  for (const name of Object.keys(crons)) {
    if (!modules.some((module) => module.name === name)) {
      throw new Error(
        `Cron schedules name module ${name}, which isn't installed`
      );
    }
  }

  resetAccountApi();

  const app = new Hono<AppEnv>();
  // What each /api request waited on (`d1`, `do`, `r2`, ...), for DevTools.
  // A WebSocket upgrade's headers can't change.
  app.use("/api/*", timing({ enabled: (c) => c.res.status !== 101 }));

  app.route("/", coreApp);

  for (const module of modules) {
    if (module.accountApi) app.route("/api", module.accountApi);

    if (module.routes) app.route("/", module.routes);
  }

  app.notFound(notFound).onError((error, c) => {
    // A body that isn't JSON, from a validator.
    if (error instanceof HTTPException && error.status === 400) {
      return apiError(c, 400, "BAD_REQUEST", error.message);
    }

    console.error(error);

    return c.json(
      {
        ok: false as const,
        error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
      },
      500
    );
  });
  // The MCP adapter calls the same routes in-process.
  accountApi();

  const mailHandler = modules.find((module) => module.email);

  return {
    async fetch(request, env, ctx) {
      if (offHost(request, env)) {
        return Response.json(
          {
            ok: false as const,
            error: { code: "NOT_FOUND", message: "Not found" },
          },
          { status: 404 }
        );
      }

      const session = requestD1Session(env.DB, request);

      return withBookmark(
        await app.fetch(request, withD1Session(env, session), ctx),
        session
      );
    },
    async email(message, env, ctx) {
      if (!mailHandler?.email) {
        message.setReject("This workspace does not receive mail");

        return;
      }

      await mailHandler.email(message, env, ctx);
    },
    scheduled(controller, env, ctx) {
      const hourly = controller.cron === CORE_CRON;

      if (hourly) {
        ctx.waitUntil(scheduledIdentitySync(env));
        ctx.waitUntil(
          cleanupExpiredOidcArtifacts(createDb(env.DB)).catch(
            (cause: unknown) => console.error("OIDC cleanup failed", cause)
          )
        );
        ctx.waitUntil(
          Promise.all([
            cleanupEventJournal(createDb(env.DB)),
            cleanupEventSubscriptions(createDb(env.DB)),
            pumpAllSubscriptions(env),
            queueStrandedDeliveries(env),
          ]).catch((cause: unknown) =>
            console.error("MCP event cleanup failed", cause)
          )
        );
        // Starts the day's backup, or continues one; nothing without `backups`.
        ctx.waitUntil(runBackupTick(env, new Date(controller.scheduledTime)));
      }

      // Every module's on the hour, and a module's own schedule only its.
      for (const module of modules) {
        if (
          module.scheduled &&
          (hourly || crons[module.name]?.includes(controller.cron))
        ) {
          ctx.waitUntil(module.scheduled(controller, env, ctx));
        }
      }
    },
    queue(batch, env, ctx) {
      const role = queueRole(env, batch.queue);

      const consume =
        role === undefined
          ? undefined
          : (coreQueues.get(role) ??
            modules.find((module) => module.queues?.[role])?.queues?.[role]);

      if (!consume) throw new Error(`No handler for queue ${batch.queue}`);

      return consume(batch, env, ctx);
    },
  } satisfies ExportedHandler<Env>;
}
