import { createDb, mcpEvent } from "@open-workspace/core/module";
import type { McpEventDefinition } from "@open-workspace/core/module";
import { PEOPLE_READ_SCOPE } from "@open-workspace/core/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { MAIL_READ_SCOPE } from "../../shared/permissions";
import { EMAIL_RECEIVED_EVENT, EMAIL_SENT_EVENT } from "../../shared/webhooks";
import type {
  EmailWebhookEvent,
  MailboxWebhookEvent,
} from "../../shared/webhooks";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxes } from "../db/schema";
import { mailboxStub } from "../mailbox";

const emailSource = z.object({
  /** The mailbox: core's `resourceId`, since the events are about one. */
  resourceId: z.string(),
  messageId: z.string(),
});

const addressSchema = z.object({
  name: z.string().nullable(),
  address: z.string(),
});

/** What both mail events say about the message: never its content. */
const messageFields = {
  mailboxId: z.string(),
  mailboxAddress: z.string(),
  messageId: z.string(),
  conversationId: z.string(),
  subject: z.string(),
};

const receivedPayload = z.object({
  ...messageFields,
  from: addressSchema.nullable(),
  receivedAt: z.iso.datetime(),
  spam: z.boolean().describe("Whether spam screening put it in Spam"),
});

const sentPayload = z.object({
  ...messageFields,
  to: z.array(addressSchema),
  sentAt: z.iso.datetime(),
});

const receivedArguments = z.object({
  from: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .optional()
    .describe(
      "Only mail from this address (ada@example.com) or domain (example.com, its subdomains too)"
    ),
  includeSpam: z
    .boolean()
    .default(false)
    .describe("Also mail spam screening put in Spam"),
});

/** The message a mail event is about, with its mailbox's address; null when it is gone. */
async function eventMessage(
  env: Env,
  { resourceId: mailboxId, messageId }: z.infer<typeof emailSource>
) {
  const [[mailbox], message] = await Promise.all([
    createDb(env.DB)
      .select({ address: mailboxAddressSql })
      .from(mailboxes)
      .where(eq(mailboxes.id, mailboxId))
      .limit(1),
    mailboxStub(env, mailboxId).getEmailPlace(messageId),
  ]);

  if (!mailbox || !message) return null;

  return {
    message,
    fields: {
      mailboxId,
      mailboxAddress: mailbox.address,
      messageId,
      conversationId: message.conversationId,
      subject: message.subject,
    },
  };
}

/**
 * Whether `address` is `from`, or on the domain `from` names or under it;
 * a domain may be written `@example.com` too.
 */
function fromMatches(address: string, from: string) {
  const sender = address.toLowerCase();
  const wanted = from.toLowerCase().replace(/^@/u, "");

  if (wanted.includes("@")) return sender === wanted;

  return sender.endsWith(`@${wanted}`) || sender.endsWith(`.${wanted}`);
}

/** The mail events MCP clients may subscribe to: who may is whoever can open the mailbox. */
/** An address as the `mailbox.*` events give it to MCP clients. */
const mailboxPayload = z.object({
  mailbox: z.object({
    id: z.string(),
    address: z.string(),
    displayName: z.string(),
    kind: z.enum(["personal", "shared"]),
  }),
});

/** A `mailbox.*` event's payload, from the address its webhook payload carries. */
const mailboxEvent = (description: string) =>
  mcpEvent({
    description,
    scope: PEOPLE_READ_SCOPE,
    permissions: ["manage_people", "manage_teams"],
    arguments: z.object({}),
    payload: mailboxPayload,
    data: (_env, source) =>
      Promise.resolve(
        source.kind === "data"
          ? (mailboxPayload.safeParse(source.data).data ?? null)
          : null
      ),
  });

export const emailMcpEvents: Record<
  EmailWebhookEvent | MailboxWebhookEvent,
  McpEventDefinition
> = {
  "mailbox.created": mailboxEvent("A personal or shared address was created."),
  "mailbox.updated": mailboxEvent(
    "An address's display name or shared membership changed."
  ),
  "mailbox.deleted": mailboxEvent("An address was deleted for good."),
  [EMAIL_RECEIVED_EVENT]: mcpEvent({
    description:
      "A message arrived in a mailbox, after spam screening and rules. Carries the sender and subject; read the message with get_conversation.",
    scope: MAIL_READ_SCOPE,
    arguments: receivedArguments,
    payload: receivedPayload,
    async data(env, source) {
      const found = await eventMessage(env, emailSource.parse(source));

      if (!found) return null;
      const { message, fields } = found;

      return {
        ...fields,
        from: message.from[0] ?? null,
        receivedAt: message.timelineAt.toISOString(),
        spam: message.mailboxState === "spam",
      };
    },
    matches: (data, args) =>
      (args.includeSpam || !data.spam) &&
      (args.from === undefined ||
        (data.from !== null && fromMatches(data.from.address, args.from))),
  }),
  [EMAIL_SENT_EVENT]: mcpEvent({
    description:
      "A message was sent from a mailbox. Carries the recipients and subject.",
    scope: MAIL_READ_SCOPE,
    arguments: z.object({}),
    payload: sentPayload,
    async data(env, source) {
      const found = await eventMessage(env, emailSource.parse(source));

      if (!found) return null;
      const { message, fields } = found;

      return {
        ...fields,
        to: message.to,
        sentAt: message.timelineAt.toISOString(),
      };
    },
  }),
};
