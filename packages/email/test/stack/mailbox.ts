import { AsyncLocalStorage } from "node:async_hooks";

import type { AiModel } from "@open-workspace/core/module";
import { MockLanguageModelV4 } from "ai/test";
import { EmailMessage } from "cloudflare:email";
import { z } from "zod";

import { MailboxDO as EmailMailboxDO } from "../../index.ts";

/**
 * Stand-ins a stack test installs on one mailbox (`testFake`). They live in the
 * object's storage, so they hold for whichever instance runs, including
 * alarms that fire on their own; `testCalls` reports what they saw.
 */
export type MailboxFakes = {
  /** Office preview jobs are recorded instead of queued, or the queue is down. */
  officePreviews?: "capture" | "fail";
  /** Push jobs (new mail, JMAP state) are recorded instead of queued, or the queue is down. */
  push?: "capture" | "fail";
  /** Webhook events are recorded instead of queued. */
  webhooks?: "capture";
  /** Email Sending refuses every message. */
  emailSend?: "fail";
  /** Writes, deletes or `head` checks in the mail bucket fail; reads still work. */
  mailStorage?: { put?: "fail"; delete?: "fail"; head?: "fail" };
  /**
   * The classification model: `rules` answers with the text of the first
   * rule whose `includes` is in the prompt (else `fallback`), `unavailable`
   * is a model whose calls fail, `throw` fails before any model exists, and
   * `abort` restarts the object, as a mailbox killed mid-delivery is.
   */
  classifier?:
    | {
        mode: "rules";
        reasoning?: AiModel["reasoning"];
        rules: { includes: string; text: string }[];
        fallback: string;
      }
    | { mode: "unavailable" }
    | { mode: "throw" }
    | { mode: "abort" };
};

/** The queues a mailbox's fakes stand in front of. */
type FakedQueue = "OFFICE_PREVIEWS" | "PUSH_NOTIFICATIONS" | "WEBHOOKS";

/** What a fake saw: queue sends, bucket writes, model calls, console errors during alarms. */
export type MailboxCall =
  | { kind: "console.error"; data: string[] }
  | { kind: "classificationModel"; data: null }
  | {
      kind: "doGenerate";
      data: { reasoning: AiModel["reasoning"]; prompt: string };
    }
  | { kind: "MAIL_STORAGE.put"; data: string }
  | { kind: "MAIL_STORAGE.head"; data: string }
  | { kind: "MAIL_STORAGE.delete"; data: string | string[] }
  // The bindings are `Queue<unknown>`: a body is whatever the module sent.
  | { kind: `${FakedQueue}.send`; data: unknown }
  | { kind: `${FakedQueue}.sendBatch`; data: unknown[] };

/** The test stack's own binding: the test process's URL; only a test deployment has it. */
const testStackEnv = z.object({ TEST_HOOKS: z.string().optional() });

const NO_BACKLOG: QueueMetrics = { backlogCount: 0, backlogBytes: 0 };

/**
 * Where a faked mailbox's alarm records what it logs: the alarm's own async
 * context. Every object of the isolate shares `console`, so swapping it
 * while one alarm ran sent other objects' errors into that mailbox's
 * storage (an I/O error in theirs), and kept doing so for good once an
 * alarm never finished.
 */
const alarmLog = new AsyncLocalStorage<(call: MailboxCall) => void>();
const isolateConsoleError = console.error;

// oxlint-disable-next-line landmines-testing/no-test-doubles -- records what a mailbox logs during its alarm, for tests that assert it; workerd has no spyOn, and the Durable Object's console never reaches the test process
console.error = (...args: unknown[]) => {
  const record = alarmLog.getStore();

  if (record) record({ kind: "console.error", data: args.map(String) });
  else isolateConsoleError(...args);
};

const FAKES_KEY = "test:fakes";
const CALLS_KEY = "test:calls";

/** The fakes installed on the mailbox whose storage this is. */
function fakesOf(ctx: DurableObjectState) {
  return ctx.storage.kv.get<MailboxFakes>(FAKES_KEY) ?? {};
}

/** What its fakes saw, oldest first. */
function callsOf(ctx: DurableObjectState) {
  return ctx.storage.kv.get<MailboxCall[]>(CALLS_KEY) ?? [];
}

function recordIn(ctx: DurableObjectState, call: MailboxCall) {
  ctx.storage.kv.put(CALLS_KEY, [...callsOf(ctx), call]);
}

/**
 * The email module's mailbox Durable Object with test-only RPC methods the
 * stack suite reaches through `/api/__test/mailbox/:id` (worker.ts).
 * The routes exist only in a test deployment, so nothing calls these
 * elsewhere, and the fakes apply only in one.
 */
export class MailboxDO extends EmailMailboxDO {
  constructor(ctx: DurableObjectState, env: Env) {
    super(
      ctx,
      testStackEnv.parse(env).TEST_HOOKS ? testBindings(ctx, env) : env
    );
  }

  /** Runs a scheduled alarm now, as `runDurableObjectAlarm` did; false when none was set. */
  async testRunAlarm() {
    if ((await this.ctx.storage.getAlarm()) === null) return false;
    await this.ctx.storage.deleteAlarm();
    await this.alarm();

    return true;
  }

  /** When the alarm is set for, or null. */
  testAlarm() {
    return this.ctx.storage.getAlarm();
  }

  /** Rows of a query against this mailbox's own SQLite storage. */
  testSql(query: string, ...params: unknown[]) {
    return this.ctx.storage.sql.exec(query, ...params).toArray();
  }

  /**
   * Makes this object look like one whose last inbox counts write to D1
   * did not land: forgets which counts D1 has and restarts (the call itself fails).
   */
  async testForgetInboxCounts() {
    this.ctx.storage.kv.delete("inboxCountsVersion");
    await this.ctx.storage.sync();
    this.ctx.abort("Restarting as a mailbox whose counts write did not land");
  }

  /** Installs (replaces) this mailbox's fakes; `{}` removes them. */
  testFake(fakes: MailboxFakes) {
    this.ctx.storage.kv.put(FAKES_KEY, fakes);
  }

  /** What the fakes saw, oldest first. */
  testCalls() {
    return callsOf(this.ctx);
  }

  override alarm() {
    // Console errors are part of what some tests assert; count them per mailbox.
    if (
      !this.fakes().classifier &&
      !this.fakes().mailStorage &&
      !this.fakes().officePreviews
    ) {
      return super.alarm();
    }

    return alarmLog.run(
      (call) => this.record(call),
      () => super.alarm()
    );
  }

  protected override classificationModel() {
    const fake = this.fakes().classifier;

    if (!fake) return super.classificationModel();
    this.record({ kind: "classificationModel", data: null });

    if (fake.mode === "abort") {
      this.ctx.abort("Killed while processing an inbound delivery");

      return Promise.reject(new Error("The mailbox was killed"));
    }

    if (fake.mode === "throw") {
      return Promise.reject(
        new Error("AI must not run before MIME storage completes")
      );
    }

    const model = new MockLanguageModelV4({
      doGenerate: (options) => {
        this.record({
          kind: "doGenerate",
          data: {
            reasoning: options.reasoning,
            prompt: JSON.stringify(options.prompt),
          },
        });

        if (fake.mode === "unavailable") {
          return Promise.reject(
            new Error("The model is deliberately unavailable")
          );
        }

        const prompt = JSON.stringify(options.prompt);

        const text =
          fake.rules.find((rule) => prompt.includes(rule.includes))?.text ??
          fake.fallback;

        return Promise.resolve({
          content: [{ type: "text", text }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        });
      },
    });

    return Promise.resolve(
      fake.mode === "unavailable"
        ? { id: "mock/unavailable", model, reasoning: undefined }
        : { id: "mock/classifier", model, reasoning: fake.reasoning }
    );
  }

  private fakes() {
    return fakesOf(this.ctx);
  }

  private record(call: MailboxCall) {
    recordIn(this.ctx, call);
  }
}

/**
 * The Worker's bindings, with a mailbox's fakes in front of the queues and
 * bucket, and the To local Email Sending needs. The fakes are read from
 * the object's storage on each call.
 */
function testBindings(ctx: DurableObjectState, env: Env) {
  /** What a faked send does: records the body, then fails when the queue is down. */
  const captured = <Sent>(
    call: MailboxCall,
    mode: "capture" | "fail",
    response: Sent
  ) =>
    new Promise<Sent>((resolve, reject) => {
      recordIn(ctx, call);

      if (mode === "fail") reject(new Error("Queue unavailable"));
      else resolve(response);
    });

  const queue = (
    name: FakedQueue,
    mode: () => "capture" | "fail" | undefined,
    real: Queue
  ) =>
    ({
      metrics: () => real.metrics(),
      send: (body, options) => {
        const faked = mode();

        if (!faked) return real.send(body, options);

        return captured({ kind: `${name}.send`, data: body }, faked, {
          metadata: { metrics: NO_BACKLOG },
        });
      },
      sendBatch: (messages, options) => {
        const faked = mode();

        if (!faked) return real.sendBatch(messages, options);

        return captured(
          {
            kind: `${name}.sendBatch`,
            data: Array.from(messages, (message) => message.body),
          },
          faked,
          { metadata: { metrics: NO_BACKLOG } }
        );
      },
    }) satisfies Queue;

  const real = env.MAIL_STORAGE;

  const bucket: R2Bucket = {
    head: (key) => {
      if (fakesOf(ctx).mailStorage?.head === "fail") {
        recordIn(ctx, { kind: "MAIL_STORAGE.head", data: key });

        return Promise.reject(new Error("R2 unavailable"));
      }

      return real.head(key);
    },
    get: (key: string, options?: R2GetOptions) => real.get(key, options),
    put: (
      key: string,
      value: Parameters<R2Bucket["put"]>[1],
      options?: R2PutOptions
    ) => {
      if (fakesOf(ctx).mailStorage?.put === "fail") {
        recordIn(ctx, { kind: "MAIL_STORAGE.put", data: key });

        return Promise.reject(new Error("R2 write failed"));
      }

      return real.put(key, value, options);
    },
    createMultipartUpload: (key, options) =>
      real.createMultipartUpload(key, options),
    resumeMultipartUpload: (key, uploadId) =>
      real.resumeMultipartUpload(key, uploadId),
    delete: (keys) => {
      if (fakesOf(ctx).mailStorage?.delete === "fail") {
        recordIn(ctx, { kind: "MAIL_STORAGE.delete", data: keys });

        return Promise.reject(new Error("R2 unavailable"));
      }

      return real.delete(keys);
    },
    list: (options) => real.list(options),
  };

  return {
    ...env,
    OFFICE_PREVIEWS: queue(
      "OFFICE_PREVIEWS",
      () => fakesOf(ctx).officePreviews,
      env.OFFICE_PREVIEWS
    ),
    PUSH_NOTIFICATIONS: queue(
      "PUSH_NOTIFICATIONS",
      () => fakesOf(ctx).push,
      env.PUSH_NOTIFICATIONS
    ),
    WEBHOOKS: queue("WEBHOOKS", () => fakesOf(ctx).webhooks, env.WEBHOOKS),
    MAIL_STORAGE: bucket,
    // The local Email Sending runtime reads To even for a Cc- or Bcc-only
    // message (workers-sdk#16789); Cloudflare's takes it without one.
    EMAIL: {
      send: (message: EmailMessage | EmailMessageBuilder) => {
        if (fakesOf(ctx).emailSend === "fail") {
          return Promise.reject(new Error("Email Sending refused it"));
        }

        if (message instanceof EmailMessage) return env.EMAIL.send(message);

        const addressed: EmailMessageBuilder = {
          ...message,
          to: message.to ?? [],
        };

        return env.EMAIL.send(addressed);
      },
    },
  };
}
