import { env as workerEnv } from "cloudflare:workers";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { poll } from "../../testing/poll.ts";
import type { HookContext, TestHook } from "../../testing/test-hooks.ts";
import { revokeUserAccess } from "../../worker/auth/revocation.ts";
import {
  consumeChallenge,
  deleteExpiredChallenges,
  recordPasskeyUse,
} from "../../worker/auth/webauthn.ts";
import { startBackupRun } from "../../worker/backups/job.ts";
import {
  configureWorkspace,
  workspaceConfig,
} from "../../worker/config/index.ts";
import { createDb } from "../../worker/db/client.ts";
import type { Database } from "../../worker/db/client.ts";
import { scimConnections, settings, users } from "../../worker/db/schema.ts";
import { consumeMcpEvents } from "../../worker/events/queue.ts";
import type { JsonObject } from "../../worker/lib/json.ts";
import { installModules, workspaceModules } from "../../worker/modules.ts";
import type { WorkspaceModule } from "../../worker/modules.ts";
import {
  BackchannelLogoutError,
  deliverBackchannelLogout,
} from "../../worker/oidc/backchannel-logout.ts";
import { sendPush } from "../../worker/push/delivery.ts";
import type { PushNotification } from "../../worker/push/delivery.ts";
import {
  syncScimConnection,
  testScimConnection,
} from "../../worker/scim/sync.ts";
import {
  consumeWebhooks,
  recordFailure,
} from "../../worker/webhooks/delivery.ts";
import type { WebhookDispatchJob } from "../../worker/webhooks/service.ts";
import { probeSchedules } from "./scope-probe.ts";

/**
 * Core's named test hooks (`hooks.call(name, ...args)`), for what only code
 * inside the Worker can do: drive the WebAuthn challenge store, SCIM syncs
 * and back-channel logouts by hand, swap declared apps and webhooks, run
 * the OIDC cleanup now.
 */

/**
 * The WebAuthn challenge store has no route of its own outside a real
 * passkey ceremony, so these run its functions in the Worker. A thrown
 * error comes back as `{ error }`, for the test to assert on.
 */
async function outcome<T>(run: () => Promise<T>) {
  try {
    return { value: await run() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

const identity = {
  "identity.consumeChallenge": (
    { env },
    id: string,
    kind: Parameters<typeof consumeChallenge>[2]
  ) => outcome(() => consumeChallenge(createDb(env.DB), id, kind)),
  "identity.deleteExpiredChallenges": ({ env }) =>
    outcome(() => deleteExpiredChallenges(createDb(env.DB))),
  // Both updates at once, in the order given, as overlapping sign-ins run them.
  "identity.recordPasskeyUses": (
    { env },
    credentialId: string,
    counters: number[]
  ) =>
    outcome(() =>
      Promise.all(
        counters.map((counter) =>
          recordPasskeyUse(createDb(env.DB), credentialId, counter)
        )
      )
    ),
} satisfies Record<string, TestHook>;

/**
 * A statement that fails when it runs, after core's own deletes in the
 * batch: the person's row inserted again, against its primary key.
 */
function failingStatements(db: Database, userId: string) {
  return [
    db.insert(users).values({
      id: userId,
      name: "Duplicate",
      email: "duplicate@example.test",
    }),
  ];
}

/**
 * Runs `revoke` with a module installed whose `sessionsRevoked` hook
 * contributes a failing statement, then puts the workspace's own modules
 * back.
 */
async function withFailingModule<T>(revoke: () => Promise<T>) {
  const modules = workspaceModules();

  installModules([
    ...modules,
    {
      name: "failing",
      hooks: {
        sessionsRevoked: failingStatements,
      },
    },
  ]);

  try {
    return await outcome(revoke);
  } finally {
    installModules(modules);
  }
}

/** A revocation whose module statement fails, to show it is one batch. */
const revocation = {
  "revocation.revokeAccessWithFailingModule": ({ env }, userId: string) =>
    withFailingModule(() => revokeUserAccess(env, createDb(env.DB), userId)),
} satisfies Record<string, TestHook>;

/**
 * Replaces a binding's value for every later request in this isolate, as
 * a redeploy with other declarations would. Tests put the original back.
 */
function redeploy(
  { env }: HookContext,
  name: "SSO_APPS" | "DECLARED_WEBHOOKS" | "DECLARED_TEAMS",
  json: string
) {
  for (const target of [env, workerEnv]) target[name] = json;
}

/** The workspace's sign-in options, as alchemy.run.ts would set them. */
const signIn = {
  "signIn.passkeys": (_, passkeys: "any" | "device-bound") => {
    const current = workspaceConfig();
    configureWorkspace({ ...current, signIn: { ...current.signIn, passkeys } });
  },
  "signIn.sessions": (_, sessions: "any" | "device-bound") => {
    const current = workspaceConfig();
    configureWorkspace({ ...current, signIn: { ...current.signIn, sessions } });
  },
  webfinger: (_, webfinger: boolean) => {
    configureWorkspace({ ...workspaceConfig(), webfinger });
  },
} satisfies Record<string, TestHook>;

/** SSO, SCIM, back-channel logout, and declared apps/webhooks. */
const sso = {
  /** The key the deploy asks the Worker with (alchemy/declarations.ts). */
  "sso.deployKey": ({ env }) => env.DEPLOY_KEY,
  /** Declares these SSO apps (JSON) as alchemy.run.ts would; the deploy applies them. */
  "sso.declareApps": (context, json: string) =>
    redeploy(context, "SSO_APPS", json),
  /** Declares these teams (JSON); the deploy applies them. */
  "sso.declareTeams": (context, json: string) =>
    redeploy(context, "DECLARED_TEAMS", json),
  /** Declares these webhook endpoints (JSON); the deploy applies them. */
  "sso.declareWebhooks": (context, json: string) =>
    redeploy(context, "DECLARED_WEBHOOKS", json),
  "sso.testScim": (_, baseUrl: string, token: string) =>
    testScimConnection(baseUrl, token),
  /**
   * One SCIM sync run. With `waitForLease`, a run the live identity-sync
   * consumer holds is waited out first, so the result is this call's own.
   */
  "sso.syncScim": ({ env }, connectionId: string, waitForLease = false) =>
    poll(
      async () => {
        if (waitForLease) {
          // Request a fresh pass after fixture edits, without racing the live
          // consumer to enqueue it. With false, deliver the existing job as-is.
          await createDb(env.DB)
            .update(scimConnections)
            .set({ syncRequestedAt: new Date() })
            .where(
              and(
                eq(scimConnections.id, connectionId),
                isNull(scimConnections.leaseUntil)
              )
            );
        }

        return syncScimConnection(env, connectionId);
      },
      (result) => result !== "skipped" || !waitForLease,
      { interval: 200 }
    ),
  /** Delivers one back-channel logout; the error, if it failed. */
  "sso.deliverBackchannelLogout": async (
    { env },
    job: { clientId: string; userId: string; uri: string }
  ) => {
    try {
      await deliverBackchannelLogout(env, job);

      return null;
    } catch (error) {
      if (!(error instanceof BackchannelLogoutError)) throw error;

      return { message: error.message, retryable: error.retryable };
    }
  },
} satisfies Record<string, TestHook>;

/** What the recorder module's hooks were called with, in order. */
const hookCalls: string[] = [];

let installedBeforeRecording: ReturnType<typeof workspaceModules> | undefined;

/** A module whose after-the-fact hooks fail, installed before the recorder. */
const failingHooks = {
  name: "failing",
  hooks: {
    personCreated: () => Promise.reject(new Error("The module failed")),
    teamsChanged: () => Promise.reject(new Error("The module failed")),
    personErased: () => Promise.reject(new Error("The module failed")),
  },
} satisfies WorkspaceModule;

/**
 * A module that keeps a row per person it was told about (in `settings`,
 * core's own table, keyed `created:<id>` and `renamed:<id>`), records its
 * other hooks, and lets team members `post` and `edit`.
 */
function recorderModule(failCreating: boolean) {
  return {
    name: "recorder",
    teamPermissions: [
      { id: "post", label: "Can post", description: "Post for the team." },
      { id: "edit", label: "Can edit", description: "Edit the team's." },
    ],
    hooks: {
      personCreating: (db, person) => [
        failCreating
          ? // Their own row again: the batch fails on its unique id.
            db
              .insert(users)
              .values({ id: person.id, name: person.name, email: person.email })
          : db.insert(settings).values({
              key: `created:${person.id}`,
              value: person.email,
              updatedAt: person.now,
            }),
      ],
      personCreated: (_env, userId) => {
        hookCalls.push(`created ${userId}`);

        return Promise.resolve();
      },
      personRenamed: (db, person) => [
        db
          .insert(settings)
          .values({
            key: `renamed:${person.id}`,
            value: person.name,
            updatedAt: person.now,
          })
          .onConflictDoUpdate({
            target: settings.key,
            set: { value: person.name },
          }),
      ],
      teamsChanged: (_env, teamIds) => {
        hookCalls.push(`teams ${[...teamIds].toSorted().join(",")}`);

        return Promise.resolve();
      },
      personErased: (_env, userId, actorId) => {
        hookCalls.push(`erased ${userId} by ${actorId}`);

        return Promise.resolve();
      },
    },
  } satisfies WorkspaceModule;
}

/** The hooks core calls on people and teams, as a module sees them. */
const peopleHooks = {
  /**
   * Installs the recorder, after a module whose hooks fail with
   * `failingFirst`; with `failCreating`, its `personCreating` statement
   * fails. False removes them.
   */
  "modules.recordPeopleHooks": (
    _,
    on: boolean,
    options: { failingFirst?: boolean; failCreating?: boolean } = {}
  ) => {
    installedBeforeRecording ??= workspaceModules();
    hookCalls.length = 0;

    installModules(
      on
        ? [
            ...installedBeforeRecording,
            ...(options.failingFirst ? [failingHooks] : []),
            recorderModule(options.failCreating ?? false),
          ]
        : installedBeforeRecording
    );
  },
  /** The recorded calls since the last read. */
  "modules.hookCalls": () => hookCalls.splice(0),
} satisfies Record<string, TestHook>;

/** The events the listener module handled, and how many more to fail. */
const handledEvents: { id: string; type: string; userId: string }[] = [];
let failuresLeft = 0;

let installedBeforeListener: ReturnType<typeof workspaceModules> | undefined;

const eventListener = {
  /**
   * Installs a module handling `user.updated` that fails its first
   * `failures` calls; null removes it.
   */
  "modules.listenToEvents": (_, failures: number | null) => {
    installedBeforeListener ??= workspaceModules();
    handledEvents.length = 0;
    failuresLeft = failures ?? 0;

    installModules(
      failures === null
        ? installedBeforeListener
        : [
            ...installedBeforeListener,
            {
              name: "listener",
              on: {
                "user.updated": (_env, event) => {
                  if (failuresLeft > 0) {
                    failuresLeft -= 1;

                    return Promise.reject(new Error("The listener failed"));
                  }

                  handledEvents.push({
                    id: event.id,
                    type: event.type,
                    userId: z
                      .object({ user: z.object({ id: z.string() }) })
                      .parse(event.data).user.id,
                  });

                  return Promise.resolve();
                },
              },
            },
          ]
    );
  },
  "modules.handledEvents": () => handledEvents.splice(0),
  /**
   * Runs the webhooks consumer, or the MCP events one for `event-*` jobs,
   * on these jobs (with their attempt counts), recording the jobs they
   * queue on either queue instead of sending them, so the live consumers
   * never race the test: each message's outcome, and the jobs.
   */
  "webhooks.consume": async (
    { env },
    messages: { body: JsonObject; attempts?: number }[]
  ) => {
    const sent: unknown[] = [];
    const noBacklog = { backlogCount: 0, backlogBytes: 0 };

    const recorder: Env["WEBHOOKS"] & Env["MCP_EVENTS"] = {
      metrics: () => Promise.resolve(noBacklog),
      send: (body) => {
        sent.push(body);

        return Promise.resolve({ metadata: { metrics: noBacklog } });
      },
      sendBatch: (batch) => {
        sent.push(...Array.from(batch, (message) => message.body));

        return Promise.resolve({ metadata: { metrics: noBacklog } });
      },
    };

    const outcomes = messages.map(() => ({ ack: false, retry: false }));
    const recorded = { ...env, WEBHOOKS: recorder, MCP_EVENTS: recorder };

    const batch = (eventJobs: boolean) =>
      ({
        queue: eventJobs ? "mcp-events" : "webhooks",
        metadata: { metrics: noBacklog },
        messages: messages.flatMap((message, index) =>
          String(message.body.type).startsWith("event-") === eventJobs
            ? [
                {
                  id: `msg_${index}`,
                  timestamp: new Date(),
                  body: message.body,
                  attempts: message.attempts ?? 1,
                  ack: () => {
                    outcomes[index] = { ack: true, retry: false };
                  },
                  retry: () => {
                    outcomes[index] = { ack: false, retry: true };
                  },
                },
              ]
            : []
        ),
        ackAll: () => {},
        retryAll: () => {},
      }) satisfies MessageBatch;

    await consumeWebhooks(batch(false), recorded);
    await consumeMcpEvents(batch(true), recorded);

    return { outcomes, sent };
  },
  /** Runs the webhooks consumer on a dispatch job; the jobs it queued. */
  "modules.dispatch": async ({ env }, job: WebhookDispatchJob) => {
    const sent: unknown[] = [];

    const noBacklog = { backlogCount: 0, backlogBytes: 0 };

    const webhooks: Env["WEBHOOKS"] = {
      metrics: () => Promise.resolve(noBacklog),
      send: (body) => {
        sent.push(body);

        return Promise.resolve({ metadata: { metrics: noBacklog } });
      },
      sendBatch: (messages) => {
        sent.push(...Array.from(messages, (message) => message.body));

        return Promise.resolve({ metadata: { metrics: noBacklog } });
      },
    };

    const acked: boolean[] = [];

    await consumeWebhooks(
      {
        queue: "webhooks",
        metadata: { metrics: noBacklog },
        messages: [
          {
            id: "msg_dispatch",
            timestamp: new Date(),
            body: job,
            attempts: 1,
            ack: () => acked.push(true),
            retry: () => acked.push(false),
          },
        ],
        ackAll: () => {},
        retryAll: () => {},
      },
      { ...env, WEBHOOKS: webhooks }
    );

    return { acked, sent };
  },
} satisfies Record<string, TestHook>;

/**
 * `sendPush` with the push queue's producer replaced by a recorder, and
 * optionally other VAPID keys: the jobs it queued.
 */
async function sendPushRecorded(
  env: Env,
  userId: string,
  notification: PushNotification,
  vapid: Partial<Pick<Env, "VAPID_PUBLIC_KEY" | "VAPID_PRIVATE_KEY">> = {}
) {
  const sent: unknown[] = [];
  const noBacklog = { backlogCount: 0, backlogBytes: 0 };

  const webPush: Env["WEB_PUSH"] = {
    metrics: () => Promise.resolve(noBacklog),
    send: (body) => {
      sent.push(body);

      return Promise.resolve({ metadata: { metrics: noBacklog } });
    },
    sendBatch: (messages) => {
      sent.push(...Array.from(messages, (message) => message.body));

      return Promise.resolve({ metadata: { metrics: noBacklog } });
    },
  };

  await sendPush({ ...env, ...vapid, WEB_PUSH: webPush }, userId, notification);

  return sent;
}

/** Where the files module keeps its files, in MEDIA. */
const FILES_PREFIX = "test-files/";

let installedBeforeFiles: ReturnType<typeof workspaceModules> | undefined;

/**
 * A module of files in R2, as a Drive's, each with its sha256 in its
 * metadata: it backs them up and restores them as streams.
 */
const filesModule: WorkspaceModule = {
  name: "files",
  backup: {
    async export(env, snapshot) {
      const listing = await env.MEDIA.list({
        prefix: FILES_PREFIX,
        include: ["customMetadata"],
      });

      const lines = [];

      for (const { key, size, customMetadata } of listing.objects) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one file at a time
        const file = await env.MEDIA.get(key);

        if (!file) continue;

        try {
          lines.push({
            key,
            // oxlint-disable-next-line eslint/no-await-in-loop -- see above
            object: await snapshot.putObject(
              { body: file.body, size, sha256: customMetadata?.sha256 ?? "" },
              { extension: "bin", contentType: "application/octet-stream" }
            ),
          });
        } catch (error) {
          snapshot.error(`${key}: ${String(error)}`);
        }
      }

      snapshot.writeLines("files", lines);

      return null;
    },
    restoreScopes: () => ["admin.workspace"],
    async restore(c, { line, object }) {
      const { key } = z.object({ key: z.string() }).parse(line);

      if (!object) return { status: "skipped", reason: "no object" };

      if (await c.env.MEDIA.head(key)) return { status: "exists" };
      await c.env.MEDIA.put(key, object.body, {
        customMetadata: { sha256: object.sha256 },
      });

      return { status: "restored" };
    },
  },
};

const filesModuleHooks = {
  /** Installs the files module; false removes it. */
  "backups.filesModule": (_, on: boolean) => {
    installedBeforeFiles ??= workspaceModules();
    installModules(
      on ? [...installedBeforeFiles, filesModule] : installedBeforeFiles
    );
  },
} satisfies Record<string, TestHook>;

export const coreHooks = {
  "push.send": (
    { env },
    userId: string,
    notification: PushNotification,
    vapid?: Partial<Pick<Env, "VAPID_PUBLIC_KEY" | "VAPID_PRIVATE_KEY">>
  ) => sendPushRecorded(env, userId, notification, vapid),
  /** The schedules the probe module's `scheduled` ran for since the last read. */
  "modules.probeSchedules": () => probeSchedules.splice(0),
  ...eventListener,
  ...identity,
  ...revocation,
  ...signIn,
  ...sso,
  ...peopleHooks,
  ...filesModuleHooks,
  /** Records a failed delivery attempt as the queue does; whether it settled. */
  "webhooks.recordFailure": ({ env }, deliveryId: string, attempt: number) =>
    recordFailure(env, deliveryId, attempt, new Error("D1 had a bad moment")),
  /** Starts snapshots at once, as "Run now" and the cron tick can; the ids started. */
  "backups.startTogether": ({ env }, times: number[]) =>
    Promise.all(times.map((time) => startBackupRun(env, new Date(time)))),
} satisfies Record<string, TestHook>;
