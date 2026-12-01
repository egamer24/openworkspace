import type {
  WebhookDeliveryJob,
  WebhookDispatchJob,
} from "@open-workspace/core/module";
import { required } from "@open-workspace/core/shared";
import { consumeWebhooks } from "@open-workspace/core/testing/worker";
import type { TestHook } from "@open-workspace/core/testing/worker";
import {
  MailSendError,
  readReceivedMessage,
  sendMail,
} from "@open-workspace/email/module";
import type { ModuleMail } from "@open-workspace/email/module";
import { archiveMailboxNow } from "@open-workspace/email/worker/mail/archive.ts";
import {
  deferEmailSentWebhook,
  submitOutgoing,
} from "@open-workspace/email/worker/mail/outbound-service.ts";
import {
  discardPreparedObjects,
  prepareOutgoingEmail,
} from "@open-workspace/email/worker/mail/outbound.ts";
import { receiveEmail } from "@open-workspace/email/worker/mail/receive.ts";
import {
  createComposerUploadIntent,
  discardComposerUploads,
  finalizeComposerUpload,
  loadComposerUpload,
  storeComposerUploadContent,
} from "@open-workspace/email/worker/mail/uploads.ts";
import { workspaceFeedbackSummary } from "@open-workspace/email/worker/mail/workspace-safety.ts";

import { bucketWith, fakeQueue, messageBatch, queueMessage } from "./fakes.ts";

/**
 * Mail-flow stack tests (composer uploads, outbound rollback, webhooks, mail
 * safety): the upload and outbound functions run here, inside the Worker,
 * with the fakes the tests need (a bucket whose deletes wait, whose puts
 * fail, or whose reads interleave two finalizers; a webhooks queue that
 * records what it is sent) built from the real bindings.
 */

/** A thrown error as a value, so a test can assert on its class and message. */
type Outcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: { name: string; message: string } };

async function outcome<T>(run: () => Promise<T>) {
  try {
    return { ok: true, value: await run() } satisfies Outcome<T>;
  } catch (error) {
    const thrown = error instanceof Error ? error : new Error(String(error));

    return {
      ok: false,
      error: { name: thrown.constructor.name, message: thrown.message },
    } satisfies Outcome<T>;
  }
}

function gate() {
  let release = () => {};

  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { opened, release };
}

export type UploadCall =
  | {
      fn: "createIntent";
      input: Omit<Parameters<typeof createComposerUploadIntent>[0], "env">;
    }
  | {
      fn: "finalize" | "load" | "loadMetadata";
      input: { mailboxId: string; userId: string; uploadId: string };
    }
  | {
      fn: "discard";
      input: { mailboxId: string; userId: string; uploadIds: string[] };
    }
  | {
      fn: "store";
      input: {
        mailboxId: string;
        userId: string;
        uploadId: string;
        contentType: string;
        contentLength?: number;
      };
      /** The body, sent as a Blob or, with `stream`, as a stream of unknown length. */
      body: Uint8Array<ArrayBuffer>;
      stream?: boolean;
    };

/**
 * A bucket whose deletes wait for `release`: how many were asked for, and
 * `settled`, which waits for them. The code under test hands its cleanup
 * to `waitUntil`, so a delete asked for and still held when the call
 * returned is one the response didn't wait for.
 */
function heldDeletes(bucket: R2Bucket) {
  const held = gate();
  const deletes: Promise<void>[] = [];

  return {
    bucket: bucketWith(bucket, {
      delete: (keys) => {
        const deleted = held.opened.then(() => bucket.delete(keys));
        deletes.push(deleted);

        return deleted;
      },
    }),
    asked: () => deletes.length,
    release: held.release,
    settled: () => Promise.allSettled(deletes),
  };
}

/** `sendMail`'s input, with attachments as text so the hook call can carry them. */
type ModuleMailInput = Omit<ModuleMail, "attachments"> & {
  attachments?: { filename: string; contentType: string; text: string }[];
};

export const hooks = {
  /** Sends as another module would; the sent message, or the refusal's code. */
  "mailFlow.moduleSendMail": async ({ env }, mail: ModuleMailInput) => {
    try {
      return await sendMail(env, {
        ...mail,
        attachments: mail.attachments?.map(({ text, ...attachment }) => ({
          ...attachment,
          // A view into a larger buffer, as a module slicing a MIME part
          // passes one: only its own bytes are attached.
          content: new TextEncoder().encode(`[${text}]`).subarray(1, -1),
        })),
      });
    } catch (error) {
      if (error instanceof MailSendError) return { refused: error.code };
      throw error;
    }
  },
  /** A received message's original, as another module reads it. */
  "mailFlow.moduleReadReceived": async (
    { env },
    mailboxId: string,
    messageId: string
  ) => {
    const raw = await readReceivedMessage(env, { mailboxId, messageId });

    return raw ? new TextDecoder().decode(raw) : null;
  },
  /** What a mailbox's deletion archives first; the raw copies it keeps. */
  "mailFlow.archiveMailboxNow": async ({ env }, mailboxId: string) => [
    ...(await archiveMailboxNow(env, mailboxId)),
  ],
  /** One function of uploads.ts, on the real bindings. */
  "mailFlow.uploads": ({ env }, call: UploadCall) => {
    switch (call.fn) {
      case "createIntent": {
        return outcome(() =>
          createComposerUploadIntent({ ...call.input, env })
        );
      }

      case "finalize": {
        return outcome(() => finalizeComposerUpload({ ...call.input, env }));
      }

      case "load": {
        return outcome(() => loadComposerUpload({ ...call.input, env }));
      }

      case "loadMetadata": {
        return outcome(() =>
          loadComposerUpload({ ...call.input, env }, { unfinished: true })
        );
      }

      case "discard": {
        return outcome(() => discardComposerUploads({ ...call.input, env }));
      }

      case "store": {
        const body = call.stream
          ? new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(call.body);
                controller.close();
              },
            })
          : new Blob([call.body], { type: call.input.contentType });

        return outcome(() =>
          storeComposerUploadContent({ ...call.input, env, body })
        );
      }

      default: {
        const unexpected: never = call;
        throw new Error(`Unknown uploads call ${JSON.stringify(unexpected)}`);
      }
    }
  },

  /**
   * Finalizes while the bucket's deletes wait: the upload, how many deletes
   * it left waiting, and the upload as loaded meanwhile; then lets the
   * deletes through.
   */
  "mailFlow.uploads.finalizeWithBlockedCleanup": async (
    { env },
    input: { mailboxId: string; userId: string; uploadId: string }
  ) => {
    const deletes = heldDeletes(env.MAIL_STORAGE);

    try {
      const upload = await finalizeComposerUpload({
        ...input,
        env: { ...env, MAIL_STORAGE: deletes.bucket },
      });

      const deferred = deletes.asked();
      const loaded = await loadComposerUpload({ ...input, env });

      return { upload, deferred, loaded };
    } finally {
      deletes.release();
      await deletes.settled();
    }
  },

  /**
   * Two finalizers of one upload, interleaved: the first holds after reading
   * the metadata until the second has read it too, and the second reads the
   * staging object only after the first is done. Both results, and the
   * upload as loaded afterwards.
   */
  "mailFlow.uploads.finalizeRace": async (
    { env },
    input: {
      mailboxId: string;
      userId: string;
      uploadId: string;
      stagingKey: string;
      metadataKey: string;
    }
  ) => {
    const { stagingKey, metadataKey, ...ids } = input;
    const secondMetadataRead = gate();
    const secondStagingRead = gate();

    const first = bucketWith(env.MAIL_STORAGE, {
      get: async (key: string, options?: R2GetOptions) => {
        const object = await env.MAIL_STORAGE.get(key, options);

        if (key === metadataKey) await secondMetadataRead.opened;

        return object;
      },
    });

    const second = bucketWith(env.MAIL_STORAGE, {
      get: async (key: string, options?: R2GetOptions) => {
        if (key === stagingKey) await secondStagingRead.opened;
        const object = await env.MAIL_STORAGE.get(key, options);

        if (key === metadataKey) secondMetadataRead.release();

        return object;
      },
    });

    try {
      const firstRun = finalizeComposerUpload({
        ...ids,
        env: { ...env, MAIL_STORAGE: first },
      });

      const secondRun = outcome(() =>
        finalizeComposerUpload({
          ...ids,
          env: { ...env, MAIL_STORAGE: second },
        })
      );

      const firstResult = await firstRun;
      secondStagingRead.release();

      return {
        first: firstResult,
        second: await secondRun,
        loaded: await loadComposerUpload({ ...ids, env }),
      };
    } finally {
      secondMetadataRead.release();
      secondStagingRead.release();
    }
  },

  /**
   * prepareOutgoingEmail on the real bindings, or with a bucket whose puts
   * fail for keys ending in `failPutSuffix`. The prepared message's preview
   * and storage keys, or the error.
   */
  "mailFlow.outbound.prepare": (
    { env },
    input: Omit<Parameters<typeof prepareOutgoingEmail>[0], "env">,
    options: { failPutSuffix?: string } = {}
  ) => {
    const { failPutSuffix } = options;

    const storage = failPutSuffix
      ? bucketWith(env.MAIL_STORAGE, {
          put: (
            key: string,
            value: Parameters<R2Bucket["put"]>[1],
            putOptions?: R2PutOptions
          ) => {
            if (key.endsWith(failPutSuffix)) {
              return Promise.reject(new Error("Simulated HTML write failure"));
            }

            return env.MAIL_STORAGE.put(key, value, putOptions);
          },
        })
      : env.MAIL_STORAGE;

    return outcome(async () => {
      const prepared = await prepareOutgoingEmail({
        ...input,
        env: { ...env, MAIL_STORAGE: storage },
      });

      return {
        preview: prepared.email.preview,
        storageKeys: prepared.storageKeys,
      };
    });
  },

  "mailFlow.outbound.discardPrepared": ({ env }, storageKeys: string[]) =>
    discardPreparedObjects(env, storageKeys),

  /**
   * submitOutgoing while the bucket's deletes (composer cleanup) wait: whether
   * it returned within `timeoutMs`, how many deletes it left waiting, and
   * what a replay of the same submission returns and leaves waiting. Then
   * lets the deletes through and removes the stored message objects.
   */
  "mailFlow.outbound.submitWithBlockedCleanup": async (
    { env },
    input: Omit<Parameters<typeof submitOutgoing>[0], "env">,
    timeoutMs: number
  ) => {
    const deletes = heldDeletes(env.MAIL_STORAGE);
    const blockingEnv: Env = { ...env, MAIL_STORAGE: deletes.bucket };
    const submission = submitOutgoing({ ...input, env: blockingEnv });
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      const raced = await Promise.race([
        submission.then(() => "returned" as const),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }),
      ]);

      const deferredFirst = deletes.asked();

      const replay =
        raced === "returned"
          ? await submitOutgoing({ ...input, env: blockingEnv })
          : null;

      return {
        raced,
        deferredFirst,
        replayInserted: replay?.inserted,
        deferredAfterReplay: deletes.asked(),
      };
    } finally {
      if (timer) clearTimeout(timer);
      deletes.release();
      await deletes.settled();
      const result = await submission;
      await env.MAIL_STORAGE.delete([
        ...result.email.attachmentsJson.map((file) => file.r2Key),
        ...(result.email.bodyHtmlR2Key ? [result.email.bodyHtmlR2Key] : []),
      ]);
    }
  },

  /**
   * deferEmailSentWebhook for a submitted and an unconfirmed message, with a
   * webhooks queue that always fails: the event of each try, once the
   * retries are done (they run after the call returns, in `waitUntil`).
   */
  "mailFlow.webhooks.emailSentWithFailingQueue": async ({ env }) => {
    const tries: string[] = [];
    const thirdTry = gate();

    const failing: Env = {
      ...env,
      WEBHOOKS: fakeQueue<WebhookDispatchJob>(([message]) => {
        tries.push(required(message, "one event per send").body.eventId);

        if (tries.length === 3) thirdTry.release();
        throw new Error("Queue unavailable");
      }),
    };

    const timelineAt = new Date("2026-08-24T12:00:00.000Z");
    deferEmailSentWebhook({
      env: failing,
      mailboxId: "mbx_webhook_state",
      email: {
        id: "msg_unconfirmed",
        timelineAt,
        transportState: "unconfirmed",
      },
    });
    deferEmailSentWebhook({
      env: failing,
      mailboxId: "mbx_webhook_state",
      email: { id: "msg_submitted", timelineAt, transportState: "submitted" },
    });

    await Promise.race([thirdTry.opened, scheduler.wait(5000)]);

    return tries;
  },

  /**
   * consumeWebhooks on one dispatch job, with a webhooks queue that records
   * the delivery jobs it is sent instead of delivering them (the live
   * consumer would otherwise race the test's own delivery).
   */
  "mailFlow.webhooks.dispatch": async ({ env }, body: WebhookDispatchJob) => {
    const sent: WebhookDeliveryJob[][] = [];

    const recording: Env = {
      ...env,
      WEBHOOKS: fakeQueue<WebhookDeliveryJob>((messages) =>
        sent.push(messages.map((message) => message.body))
      ),
    };

    const outcomeOf = { ack: 0, retry: 0 };

    const batch = messageBatch(
      "openworkspace-webhooks",
      [
        queueMessage(body, 1, {
          ack: () => void (outcomeOf.ack += 1),
          retry: () => void (outcomeOf.retry += 1),
        }),
      ],
      {
        ackAll: () => void (outcomeOf.ack += 1),
        retryAll: () => void (outcomeOf.retry += 1),
      }
    );

    await consumeWebhooks(batch, recording);

    return { ...outcomeOf, sent };
  },

  /**
   * Inbound mail as Email Routing hands it over, with mail storage failing
   * every write under `failPutsUnder` (one mailbox's prefix, say). The
   * rejection and the error the handler threw, if any.
   */
  "mailFlow.receiveEmail": async (
    { env },
    input: { from: string; to: string; raw: string; failPutsUnder: string }
  ) => {
    let rejection: string | undefined;
    const bytes = new TextEncoder().encode(input.raw);

    const message: ForwardableEmailMessage = {
      from: input.from,
      to: input.to,
      raw: new Blob([bytes]).stream(),
      headers: new Headers(),
      rawSize: bytes.byteLength,
      setReject: (reason) => void (rejection = reason),
      forward: () => Promise.reject(new Error("must not forward")),
      reply: () => Promise.reject(new Error("must not reply")),
    };

    const storage = bucketWith(env.MAIL_STORAGE, {
      put: (
        key: string,
        value: Parameters<R2Bucket["put"]>[1],
        putOptions?: R2PutOptions
      ) =>
        key.startsWith(input.failPutsUnder)
          ? Promise.reject(new Error("Simulated mail storage failure"))
          : env.MAIL_STORAGE.put(key, value, putOptions),
    });

    const result = await outcome(() =>
      receiveEmail(message, { ...env, MAIL_STORAGE: storage })
    );

    return { rejection, error: result.ok ? null : result.error.message };
  },

  "mailFlow.workspaceFeedbackSummary": (
    { env },
    mailboxId: string,
    address: string
  ) => workspaceFeedbackSummary(env.DB, mailboxId, address),
} satisfies Record<string, TestHook>;
