/**
 * Sending what a person wrote in the app (or an API client): a new
 * message, a reply or a forward, each with its signature, its thread, the
 * address it comes from, and the draft it was written in discarded once
 * sent. The routes, MCP (through them) and JMAP all send this way.
 */
import { createId } from "@open-workspace/core/module";
import type { z } from "zod";

import { mailboxStub } from "../mailbox";
import type { Email } from "../mailbox/schema";
import { submitOutgoing } from "./outbound-service";
import { shouldDetachOutboundReply } from "./outbound-threading";
import {
  OutgoingContextError,
  resolveForwardContext,
  resolveReplyContext,
  replySourceContext,
} from "./outgoing-context";
import { canReplyFrom } from "./reply-plan";
import type { composeSchema, forwardSchema, replySchema } from "./schemas";
import { withSignature } from "./signatures";

type Body<S extends z.ZodType> = z.output<S>;

export type SendRequest =
  | {
      kind: "new";
      message: Body<typeof composeSchema>;
      /**
       * The message it answers when the caller found it (a JMAP draft names
       * it by Message-ID); otherwise the one its saved draft names.
       */
      answers?: Email | null;
    }
  | {
      kind: "reply";
      sourceEmailId: string;
      message: Body<typeof replySchema>;
    }
  | {
      kind: "forward";
      sourceEmailId: string;
      message: Body<typeof forwardSchema>;
    };

/** The address sent from, as `accessibleMailbox` gives it. */
type SendingMailbox = {
  id: string;
  address: string;
  displayName: string;
  ownerUserId: string | null;
};

/**
 * Sends `request` from `mailbox` as `sender`, once per request id. Whether
 * a reply left its conversation (sent to people outside it) comes back as
 * `detached`. Throws the outgoing errors the routes map to answers.
 */
export async function sendMessage(input: {
  env: Env;
  requestUrl: string;
  sender: { id: string; name: string };
  keepDraft?: boolean;
  mailbox: SendingMailbox;
  request: SendRequest;
}) {
  const { env, mailbox, request, sender } = input;

  const { draftId, draftVersion } = request.message;

  if ((draftId === undefined) !== (draftVersion === undefined)) {
    throw new OutgoingContextError(
      400,
      "BAD_REQUEST",
      "Supply both draftId and draftVersion when sending a draft"
    );
  }

  const common = {
    env,
    requestUrl: input.requestUrl,
    draft:
      draftId && draftVersion
        ? { id: draftId, version: draftVersion, keep: input.keepDraft }
        : undefined,
  };

  let sent: Awaited<ReturnType<typeof submitOutgoing>>;
  let detached = false;

  switch (request.kind) {
    case "new": {
      const message = await withSignature({
        env,
        sender,
        mailbox,
        kind: "new",
        message: request.message,
      });

      // A reply begun in a mail app (and finished here, or sent from it):
      // it names the message it answers, and it threads as replies do.
      const source =
        request.answers === undefined
          ? await draftAnswers(env, mailbox.id, sender.id, draftId)
          : request.answers;

      const reply = source
        ? await replySourceContext(env.DB, mailbox.id, mailbox.address, source)
        : null;

      detached = reply
        ? shouldDetachOutboundReply({
            ...reply,
            to: message.to,
            cc: message.cc,
          })
        : false;
      sent = await submitOutgoing({
        ...common,
        compose: { ...message, userId: sender.id },
        conversationId:
          source && !detached ? source.conversationId : createId("conv"),
        related: source,
        forwarded: null,
        includeRelatedContext: false,
        fromAddress: reply?.from?.address ?? mailbox.address,
        fromName: reply?.from?.displayName ?? mailbox.displayName,
      });
      break;
    }

    case "reply": {
      const reply = await withSignature({
        env,
        sender,
        mailbox,
        kind: "reply",
        message: request.message,
      });

      const context = await resolveReplyContext({
        env,
        mailboxId: mailbox.id,
        ownAddress: mailbox.address,
        sourceEmailId: request.sourceEmailId,
        mode: reply.mode,
        cc: reply.cc,
        bcc: reply.bcc,
      });

      detached = context.detached;
      sent = await submitOutgoing({
        ...common,
        compose: {
          requestId: reply.requestId,
          draftId: reply.draftId,
          draftVersion: reply.draftVersion,
          mailboxId: reply.mailboxId,
          userId: sender.id,
          ...context.recipients,
          subject: context.subject,
          bodyText: reply.bodyText,
          bodyHtml: reply.bodyHtml,
          attachments: reply.attachments,
          inlineImages: reply.inlineImages,
        },
        conversationId: detached
          ? createId("conv")
          : context.source.conversationId,
        related: context.source,
        forwarded: null,
        includeRelatedContext: context.includeRelatedContext,
        // Mail that came through an alias is answered from that alias.
        fromAddress: context.from?.address ?? mailbox.address,
        fromName: context.from?.displayName ?? mailbox.displayName,
      });
      break;
    }

    case "forward": {
      const message = await withSignature({
        env,
        sender,
        mailbox,
        kind: "reply",
        message: request.message,
      });

      const context = await resolveForwardContext({
        env,
        mailboxId: mailbox.id,
        sourceEmailId: request.sourceEmailId,
      });

      sent = await submitOutgoing({
        ...common,
        compose: {
          ...message,
          userId: sender.id,
          subject: context.subject,
        },
        conversationId: createId("conv"),
        related: null,
        forwarded: context.source,
        includeRelatedContext: false,
        fromAddress: mailbox.address,
        fromName: mailbox.displayName,
      });
      break;
    }

    default: {
      const unexpected: never = request;
      throw new Error(`Unknown message kind ${JSON.stringify(unexpected)}`);
    }
  }

  return { ...sent, detached };
}

/** The message a new message's draft answers, if it names one that can be answered. */
async function draftAnswers(
  env: Env,
  mailboxId: string,
  userId: string,
  draftId: string | undefined
) {
  if (!draftId) return null;
  const stub = mailboxStub(env, mailboxId);
  const draft = await stub.getDraft(userId, draftId);

  if (draft?.kind !== "compose" || !draft.sourceEmailId) return null;
  const source = await stub.getEmail(draft.sourceEmailId);

  return source && canReplyFrom(source) ? source : null;
}
