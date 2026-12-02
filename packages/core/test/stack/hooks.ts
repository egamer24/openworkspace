import { env as workerEnv } from "cloudflare:workers";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { poll } from "../../testing/poll.ts";
import type { HookContext, TestHook } from "../../testing/test-hooks.ts";
import {
  createMailboxAddress,
  deleteMailboxAddress,
} from "../../worker/admin/mailbox-routes.ts";
import { revokeUserAccess } from "../../worker/auth/revocation.ts";
import {
  consumeChallenge,
  deleteExpiredChallenges,
  recordPasskeyUse,
} from "../../worker/auth/webauthn.ts";
import { startBackupRun } from "../../worker/backups/job.ts";
import { createDb } from "../../worker/db/client.ts";
import type { Database } from "../../worker/db/client.ts";
import { mailboxes, scimConnections, users } from "../../worker/db/schema.ts";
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
import { syncDeclaredSsoApps } from "../../worker/sso/declared-apps.ts";
import { syncDeclaredWebhooks } from "../../worker/webhooks/declared.ts";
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
  return [db.insert(users).values({ id: userId, name: "Duplicate" })];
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

let redeploys = 0;

/**
 * Replaces a binding's value for every later request in this isolate, as
 * a redeploy with other declarations would. Tests put the original back.
 * A redeploy starts a new isolate, which remembers nothing it applied
 * (lib/declared-sync.ts); this one does, by its JSON. So each redeploy's
 * JSON ends in whitespace no earlier one had, and is new to the isolate.
 */
function redeploy(
  { env }: HookContext,
  name: "SSO_APPS" | "DECLARED_WEBHOOKS",
  json: string
) {
  redeploys += 1;
  const fresh = `${json}\n${redeploys.toString(2).replaceAll("0", " ").replaceAll("1", "\t")}`;

  for (const target of [env, workerEnv]) target[name] = fresh;
}

/** SSO, SCIM, back-channel logout, and declared apps/webhooks. */
const sso = {
  /** Declares these SSO apps (JSON) as alchemy.run.ts would; they apply on the next sync. */
  "sso.declareApps": (context, json: string) =>
    redeploy(context, "SSO_APPS", json),
  "sso.syncDeclaredApps": (context) => {
    // As a fresh isolate would, without the minute's wait.
    redeploy(context, "SSO_APPS", context.env.SSO_APPS ?? "[]");

    return syncDeclaredSsoApps(context.env);
  },
  /** Declares these webhook endpoints (JSON); they apply on the next sync. */
  "sso.declareWebhooks": (context, json: string) =>
    redeploy(context, "DECLARED_WEBHOOKS", json),
  "sso.syncDeclaredWebhooks": ({ env }) => syncDeclaredWebhooks(env),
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

/** A queued webhook event, as far as these tests read it. */
const recordedJob = z.object({
  eventType: z.string(),
  source: z.object({
    data: z
      .object({ mailbox: z.object({ id: z.string() }).optional() })
      .optional(),
  }),
});

/**
 * Runs `run` with a WEBHOOKS queue that records what it is sent; the
 * result, and the events queued. The deferred tasks (`waitUntil`) call
 * `send` before their first await, so the events are in by then.
 */
async function withRecordedWebhooks<T>(
  env: Env,
  run: (env: Env) => Promise<T>
) {
  const events: { eventType: string; mailboxId: string }[] = [];

  const noBacklog = { backlogCount: 0, backlogBytes: 0 };

  const record = (job: z.infer<typeof recordedJob>) => {
    events.push({
      eventType: job.eventType,
      mailboxId: job.source.data?.mailbox?.id ?? "",
    });
  };

  const webhooks: Env["WEBHOOKS"] = {
    metrics: () => Promise.resolve(noBacklog),
    send: (body) => {
      record(recordedJob.parse(body));

      return Promise.resolve({ metadata: { metrics: noBacklog } });
    },
    sendBatch: (messages) => {
      for (const message of messages) record(recordedJob.parse(message.body));

      return Promise.resolve({ metadata: { metrics: noBacklog } });
    },
  };

  const result = await run({ ...env, WEBHOOKS: webhooks });

  return { result, events };
}

/**
 * A small module such as a throwaway-address one: it creates aliases of a
 * mailbox for a person, and deletes them once that person may no longer
 * send from it. Its own table is this map, alias id to creator.
 */
const moduleAliases = new Map<string, string>();

/** The aliases the module deleted on an access change, in order. */
const lostAliases: string[] = [];

let installedBeforeAliases: ReturnType<typeof workspaceModules> | undefined;

async function mayStillSend(env: Env, aliasId: string, userId: string) {
  const row = await env.DB.prepare(
    `SELECT 1 FROM mailboxes AS alias
     INNER JOIN mailbox_access ON mailbox_access.mailbox_id = alias.alias_of
     INNER JOIN users ON users.id = mailbox_access.user_id
     WHERE alias.id = ? AND mailbox_access.user_id = ?
       AND mailbox_access.can_send = 1 AND users.status = 'active'`
  )
    .bind(aliasId, userId)
    .first();

  return Boolean(row);
}

const aliasModule = {
  /** Installs the alias module; false removes it and forgets its aliases. */
  "modules.aliasModule": (_, on: boolean) => {
    installedBeforeAliases ??= workspaceModules();
    moduleAliases.clear();
    lostAliases.length = 0;

    installModules(
      on
        ? [
            ...installedBeforeAliases,
            {
              name: "aliases",
              hooks: {
                mailboxAccessChanged: async (env) => {
                  const db = createDb(env.DB);

                  for (const [aliasId, userId] of moduleAliases) {
                    // oxlint-disable-next-line eslint/no-await-in-loop -- a test module with a handful of aliases
                    if (await mayStillSend(env, aliasId, userId)) continue;

                    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
                    await deleteMailboxAddress(env, db, aliasId);
                    moduleAliases.delete(aliasId);
                    lostAliases.push(aliasId);
                  }
                },
                mailboxDeleted: (_env, id) => {
                  moduleAliases.delete(id);

                  return Promise.resolve();
                },
              },
            },
          ]
        : installedBeforeAliases
    );
  },
  /**
   * Creates `address` as an alias of `aliasOf` for `userId`, through the
   * module API: the alias has its target's owner or team. The created id
   * or refusal, and the webhook events queued.
   */
  "modules.createAlias": (
    { env },
    aliasOf: string,
    address: string,
    userId: string
  ) =>
    withRecordedWebhooks(env, async (recording) => {
      const db = createDb(env.DB);

      const [target] = await db
        .select({
          ownerUserId: mailboxes.ownerUserId,
          teamId: mailboxes.teamId,
        })
        .from(mailboxes)
        .where(eq(mailboxes.id, aliasOf))
        .limit(1);

      const created = await createMailboxAddress(
        recording,
        db,
        {
          address,
          displayName: "Throwaway",
          ownerUserId: target?.ownerUserId ?? null,
          teamId: target?.teamId ?? null,
          delivery: "alias",
          aliasOf,
        },
        userId
      );

      if ("mailboxId" in created) moduleAliases.set(created.mailboxId, userId);

      return created;
    }),
  /** The aliases the module deleted since the last read. */
  "modules.lostAliases": () => lostAliases.splice(0),
} satisfies Record<string, TestHook>;

/** What modules' address hooks were called with, in order. */
const addressHookCalls: string[] = [];

let installedBeforeRecording: ReturnType<typeof workspaceModules> | undefined;

/** A module whose address and erasure hooks fail, installed before the recorder. */
const failingHooks = {
  name: "failing",
  hooks: {
    mailboxSaved: () => Promise.reject(new Error("The module failed")),
    mailboxDeleted: () => Promise.reject(new Error("The module failed")),
    personErased: () => Promise.reject(new Error("The module failed")),
  },
} satisfies WorkspaceModule;

/** Mailbox hooks a module sees, and deletions with their webhook events. */
const addressHooks = {
  /**
   * Installs a module that records `mailboxSaved`/`mailboxDeleted`/
   * `personErased`, after one whose hooks fail with `failingFirst`; false
   * removes them.
   */
  "modules.recordAddressHooks": (_, on: boolean, failingFirst = false) => {
    installedBeforeRecording ??= workspaceModules();
    addressHookCalls.length = 0;

    installModules(
      on
        ? [
            ...installedBeforeRecording,
            ...(failingFirst ? [failingHooks] : []),
            {
              name: "recorder",
              hooks: {
                mailboxSaved: (_env, id) => {
                  addressHookCalls.push(`saved ${id}`);

                  return Promise.resolve();
                },
                mailboxDeleted: (_env, id) => {
                  addressHookCalls.push(`deleted ${id}`);

                  return Promise.resolve();
                },
                personErased: (_env, userId) => {
                  addressHookCalls.push(`erased ${userId}`);

                  return Promise.resolve();
                },
              },
            },
          ]
        : installedBeforeRecording
    );
  },
  /** The recorded calls since the last read. */
  "modules.addressHookCalls": () => addressHookCalls.splice(0),
  /** Deletes an address as the admin API does; the webhook events it queued. */
  "modules.deleteAddress": ({ env }, mailboxId: string) =>
    withRecordedWebhooks(env, (recording) =>
      deleteMailboxAddress(recording, createDb(env.DB), mailboxId)
    ),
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
  ...sso,
  ...addressHooks,
  ...aliasModule,
  ...filesModuleHooks,
  /** Records a failed delivery attempt as the queue does; whether it settled. */
  "webhooks.recordFailure": ({ env }, deliveryId: string, attempt: number) =>
    recordFailure(env, deliveryId, attempt, new Error("D1 had a bad moment")),
  /** Starts snapshots at once, as "Run now" and the cron tick can; the ids started. */
  "backups.startTogether": ({ env }, times: number[]) =>
    Promise.all(times.map((time) => startBackupRun(env, new Date(time)))),
} satisfies Record<string, TestHook>;
