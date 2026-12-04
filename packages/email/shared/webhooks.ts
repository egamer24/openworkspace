import type { WebhookEventDeclaration } from "@open-workspace/core/shared";

/** The webhook events the mail module sends. */
export const EMAIL_RECEIVED_EVENT = "email.received";
export const EMAIL_SENT_EVENT = "email.sent";

export type EmailWebhookEvent =
  | typeof EMAIL_RECEIVED_EVENT
  | typeof EMAIL_SENT_EVENT;

/** Addresses created, changed or deleted, for whoever manages people or teams. */
export type MailboxWebhookEvent =
  | "mailbox.created"
  | "mailbox.updated"
  | "mailbox.deleted";

/**
 * The module's events as core offers them (`webhookEvents` on its server and
 * browser halves). The `email.*` ones carry a mailbox's mail.
 */
export const emailWebhookEvents: Record<
  EmailWebhookEvent | MailboxWebhookEvent,
  WebhookEventDeclaration
> = {
  [EMAIL_RECEIVED_EVENT]: {
    label: "Email received",
    description: "After spam and AI routing, including text and HTML body.",
    resource: "mailbox",
  },
  [EMAIL_SENT_EVENT]: {
    label: "Email sent",
    description: "After an outgoing message is persisted and submitted.",
    resource: "mailbox",
  },
  "mailbox.created": {
    label: "Mailbox created",
    description: "A personal or shared mailbox was provisioned.",
  },
  "mailbox.updated": {
    label: "Mailbox updated",
    description: "Display name or shared membership changed.",
  },
  "mailbox.deleted": {
    label: "Mailbox deleted",
    description: "A mailbox was permanently removed.",
  },
};

/** The kind of webhook source the module queues: a message in a mailbox (worker/mail/webhook-source.ts). */
export const EMAIL_WEBHOOK_SOURCE = "email";

/** The stable id of a mail event, so a retried queue message is delivered once. */
export function emailWebhookEventId(
  eventType: EmailWebhookEvent,
  mailboxId: string,
  messageId: string
) {
  return `evt_${eventType.replace(".", "_")}_${mailboxId}_${messageId}`;
}
