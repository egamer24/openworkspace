/**
 * What other modules may use of mail (`@open-workspace/email/module`):
 * sending from a mailbox on someone's behalf, and reading what the
 * `email.received` and `email.sent` events name. Anything else in this
 * package can change in any release.
 */
import { createDb, createId } from "@open-workspace/core/module";
import type { ModuleEvent } from "@open-workspace/core/module";
import { users } from "@open-workspace/core/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { MAX_COMPOSER_ATTACHMENT_COUNT } from "../shared/mail";
import { EMAIL_RECEIVED_EVENT, EMAIL_SENT_EVENT } from "../shared/webhooks";
import { getMailboxAccess } from "./mail/access";
import { messageIdForRequest } from "./mail/outbound";
import { submitOutgoing } from "./mail/outbound-service";
import { composeSchema } from "./mail/schemas";
import {
  createComposerUploadIntent,
  finalizeComposerUpload,
  storeComposerUploadContent,
  UploadValidationError,
} from "./mail/uploads";
import type { MailEventData } from "./mail/webhook-source";
import { mailboxStub } from "./mailbox";

export type { MailEventData } from "./mail/webhook-source";

/** Why `sendMail` refused: the sender can't send from the mailbox, or the message is invalid. */
export class MailSendError extends Error {
  constructor(
    readonly code: "FORBIDDEN" | "INVALID",
    message: string
  ) {
    super(message);
    this.name = "MailSendError";
  }
}

export type ModuleMail = {
  /** The mailbox it's sent from, and stored in (its Sent). */
  mailboxId: string;
  /**
   * Who sends it: an active person with send rights on the mailbox, checked
   * now. A module sending later on someone's behalf (a booking's
   * confirmation) names that person.
   */
  userId: string;
  /**
   * The same key sends one message: a retried call (an event handled again)
   * returns the message the first one sent. Use the event's id, say.
   */
  idempotencyKey: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html?: string;
  /** E.g. an invitation: `{ filename: "invite.ics", contentType: "text/calendar; method=REQUEST", content }`. */
  attachments?: {
    filename: string;
    contentType: string;
    content: Uint8Array<ArrayBuffer>;
  }[];
};

/**
 * Sends a message from a mailbox the way the app sends what a person
 * writes: stored in its Sent, archived, and announced as `email.sent`.
 * Throws `MailSendError` when `userId` can't send from the mailbox or the
 * message is invalid.
 */
export async function sendMail(env: Env, mail: ModuleMail) {
  const db = createDb(env.DB);

  const [sender, access] = await Promise.all([
    db
      .select({ name: users.name, status: users.status })
      .from(users)
      .where(eq(users.id, mail.userId))
      .limit(1)
      .then(([row]) => row),
    getMailboxAccess(db, mail.userId, mail.mailboxId),
  ]);

  if (sender?.status !== "active" || !access?.canSend) {
    throw new MailSendError(
      "FORBIDDEN",
      "This person can't send from this mailbox"
    );
  }

  const requestId = await requestUuid(mail.mailboxId, mail.idempotencyKey);

  // Sent already: its attachments would upload again under new ids, which
  // the request's fingerprint would take for different content.
  const existing = await mailboxStub(env, mail.mailboxId).getEmail(
    await messageIdForRequest(mail.mailboxId, requestId)
  );

  if (existing?.direction === "outgoing") {
    return {
      messageId: existing.id,
      conversationId: existing.conversationId,
    };
  }

  const attachments = mail.attachments ?? [];

  if (attachments.length > MAX_COMPOSER_ATTACHMENT_COUNT) {
    throw new MailSendError(
      "INVALID",
      `A message can have at most ${MAX_COMPOSER_ATTACHMENT_COUNT} attachments`
    );
  }

  const uploadIds = await Promise.all(
    attachments.map((attachment) => uploadAttachment(env, mail, attachment))
  ).catch((error: Error) => {
    if (error instanceof UploadValidationError) {
      throw new MailSendError("INVALID", error.message);
    }

    throw error;
  });

  const parsed = composeSchema.safeParse({
    requestId,
    mailboxId: mail.mailboxId,
    to: mail.to,
    cc: mail.cc ?? [],
    bcc: mail.bcc ?? [],
    replyTo: mail.replyTo,
    subject: mail.subject,
    bodyText: mail.text,
    bodyHtml: mail.html,
    attachments: uploadIds.map((uploadId) => ({ uploadId })),
  });

  if (!parsed.success) {
    throw new MailSendError("INVALID", z.prettifyError(parsed.error));
  }

  const { storedImages: _, ...compose } = parsed.data;

  const sent = await submitOutgoing({
    env,
    // Download links in the message point at the workspace.
    requestUrl: env.IDENTITY_PROVIDER_ORIGIN,
    compose: { ...compose, userId: mail.userId },
    conversationId: createId("conv"),
    related: null,
    forwarded: null,
    includeRelatedContext: false,
    fromAddress: access.address,
    fromName: access.displayName,
  });

  return {
    messageId: sent.email.id,
    conversationId: sent.email.conversationId,
  };
}

/** A UUID (`composeSchema`'s request id) that the key always gives. */
async function requestUuid(mailboxId: string, key: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`module-mail\0${mailboxId}\0${key}`)
  );

  const hex = Array.from(new Uint8Array(digest).subarray(0, 16), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function uploadAttachment(
  env: Env,
  mail: ModuleMail,
  attachment: NonNullable<ModuleMail["attachments"]>[number]
) {
  const owner = { env, mailboxId: mail.mailboxId, userId: mail.userId };

  const intent = await createComposerUploadIntent({
    ...owner,
    filename: attachment.filename,
    contentType: attachment.contentType,
    size: attachment.content.byteLength,
  });

  await storeComposerUploadContent({
    ...owner,
    uploadId: intent.id,
    // A view into a larger buffer sends only its own bytes.
    body: attachment.content.slice().buffer,
    contentType: intent.contentType,
    contentLength: attachment.content.byteLength,
  });

  return (await finalizeComposerUpload({ ...owner, uploadId: intent.id })).id;
}

/**
 * The payload of an `email.received` or `email.sent` event a module's
 * `on` handler got: the mailbox and the message, as the webhook has it.
 */
export function mailEventData(event: ModuleEvent) {
  if (event.type !== EMAIL_RECEIVED_EVENT && event.type !== EMAIL_SENT_EVENT) {
    throw new Error(`${event.type} is not a mail event`);
  }

  // SAFETY: core builds a mail event's data with `emailWebhookData`, whose
  // result is `MailEventData`.
  return event.data as MailEventData;
}

/**
 * The message as it arrived (its MIME, with every part, such as a
 * `text/calendar` invitation), for a received message; null for one this
 * workspace sent, or once it's deleted.
 */
export async function readReceivedMessage(
  env: Env,
  input: { mailboxId: string; messageId: string }
) {
  const email = await mailboxStub(env, input.mailboxId).getEmail(
    input.messageId
  );

  if (email?.direction !== "incoming" || !email.rawMimeR2Key) return null;
  const object = await env.MAIL_STORAGE.get(email.rawMimeR2Key);

  return object ? new Uint8Array(await object.arrayBuffer()) : null;
}
