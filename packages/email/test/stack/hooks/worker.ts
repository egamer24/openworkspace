import type { TestHook } from "@open-workspace/core/testing/worker";
import { jmapRoutes } from "@open-workspace/email/worker/jmap/routes.ts";
import { prepareOutboundDelivery } from "@open-workspace/email/worker/mail/outbound-delivery.ts";
import { signRemoteToken } from "@open-workspace/email/worker/mail/remote-token.ts";
import { discardComposerUploads } from "@open-workspace/email/worker/mail/uploads.ts";
import { mailboxStub } from "@open-workspace/email/worker/mailbox/index.ts";

/** Test hooks for the stack tests of this area (see index.ts): worker.test.ts, remote-content.test.ts. */
export const hooks = {
  /** The HTML a stored outgoing message is delivered with, as the sender builds it. */
  "worker.outboundDeliveryHtml": async (
    { env },
    mailboxId: string,
    messageId: string
  ) => {
    const email = await mailboxStub(env, mailboxId).getEmail(messageId);

    if (!email) throw new Error(`No message ${messageId} in ${mailboxId}`);
    const delivery = await prepareOutboundDelivery(env, email);

    return delivery.html;
  },
  /** A remote image token as the Worker would have issued it for `url` at `now`. */
  "worker.remoteToken": (
    { env },
    userId: string,
    mailboxId: string,
    url: string,
    now: number
  ) => signRemoteToken(env.MAIL_REMOTE_KEY, userId, mailboxId, url, now),
  /**
   * A JMAP upload of `size` bytes with no Content-Length, streamed a MiB at
   * a time: its answer, and how many bytes the Worker read of it.
   */
  "worker.streamedJmapUpload": async (
    { env, ctx },
    input: { origin: string; token: string; accountId: string; size: number }
  ) => {
    const chunk = 1024 * 1024;
    let read = 0;

    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (read >= input.size) {
          controller.close();

          return;
        }

        const bytes = new Uint8Array(Math.min(chunk, input.size - read));
        read += bytes.byteLength;
        controller.enqueue(bytes);
      },
    });

    const response = await jmapRoutes.fetch(
      new Request(`${input.origin}/jmap/upload/${input.accountId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.token}`,
          "content-type": "application/octet-stream",
        },
        body,
      }),
      env,
      ctx
    );

    return { status: response.status, read, body: await response.text() };
  },
  /** Discards composer uploads that were never sent. */
  "worker.discardComposerUploads": async (
    { env },
    input: { mailboxId: string; userId: string; uploadIds: string[] }
  ) => {
    await discardComposerUploads({ env, ...input });
  },
} satisfies Record<string, TestHook>;
