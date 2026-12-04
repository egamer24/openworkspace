import { createDb } from "@open-workspace/core/module";
import { eq } from "drizzle-orm";

import {
  forwardSubject,
  MAX_MAIL_RECIPIENTS,
  replySubject,
} from "../../shared/mail";
import type { ReplyActionMode } from "../../shared/mail";
import { mailboxAddressSql } from "../db/mailboxes";
import { mailboxes } from "../db/schema";
import { mailboxStub } from "../mailbox";
import type { Email } from "../mailbox/schema";
import { shouldDetachOutboundReply } from "./outbound-threading";
import { dedupeRecipientFields, recipientCount } from "./recipients";
import { buildReplyPlan, canReplyFrom, replyAlias } from "./reply-plan";

type OutgoingContextCode = "BAD_REQUEST" | "NOT_FOUND" | "NOT_READY";

export class OutgoingContextError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: OutgoingContextCode,
    message: string
  ) {
    super(message);
  }
}

export async function resolveForwardContext(input: {
  env: Env;
  mailboxId: string;
  sourceEmailId: string;
}) {
  const source = await mailboxStub(input.env, input.mailboxId).getEmail(
    input.sourceEmailId
  );

  if (!source) {
    throw new OutgoingContextError(
      404,
      "NOT_FOUND",
      "Forwarded message was not found"
    );
  }

  return {
    source,
    subject: forwardSubject(source.subject),
  };
}

/** A mailbox's aliases: addresses a reply may come from instead of its own. */
export function mailboxAliases(db: D1Database, mailboxId: string) {
  return createDb(db)
    .select({ address: mailboxAddressSql, displayName: mailboxes.displayName })
    .from(mailboxes)
    .where(eq(mailboxes.aliasOf, mailboxId));
}

export async function resolveReplyContext(input: {
  env: Env;
  mailboxId: string;
  ownAddress: string;
  sourceEmailId: string;
  mode: ReplyActionMode;
  cc?: string[];
  bcc?: string[];
}) {
  const stub = mailboxStub(input.env, input.mailboxId);
  const source = await stub.getEmail(input.sourceEmailId);

  if (!source) {
    throw new OutgoingContextError(
      404,
      "NOT_FOUND",
      "Reply source was not found"
    );
  }

  if (!canReplyFrom(source)) {
    throw new OutgoingContextError(
      409,
      "NOT_READY",
      "Wait until the parent message has a confirmed Message-ID"
    );
  }

  const { plan, from, ownAddress } = await replySourceContext(
    input.env.DB,
    input.mailboxId,
    input.ownAddress,
    source
  );

  const action = plan.actions.find(
    (candidate) => candidate.mode === input.mode
  );

  if (!action) {
    throw new OutgoingContextError(
      400,
      "BAD_REQUEST",
      "Reply mode is not available"
    );
  }

  const recipients = dedupeRecipientFields({
    to: action.to,
    cc: input.cc ?? action.cc,
    bcc: input.bcc ?? action.bcc ?? [],
  });

  const count = recipientCount(recipients);

  if (!count) {
    throw new OutgoingContextError(
      400,
      "BAD_REQUEST",
      "Add at least one recipient in To, Cc, or Bcc"
    );
  }

  if (count > MAX_MAIL_RECIPIENTS) {
    throw new OutgoingContextError(
      400,
      "BAD_REQUEST",
      `An email can have at most ${MAX_MAIL_RECIPIENTS} recipients across To, Cc, and Bcc`
    );
  }

  return {
    from,
    detached: shouldDetachOutboundReply({ ownAddress, plan, ...recipients }),
    source,
    recipients,
    subject: replySubject(source.subject),
    includeRelatedContext: await stub.hasNewConversationRecipients(
      source.conversationId,
      ownAddress,
      recipients
    ),
  };
}

/** Computes the reply actions and sending identity from all of the mailbox's addresses. */
export async function replySourceContext(
  db: D1Database,
  mailboxId: string,
  mailboxAddress: string,
  source: Email
) {
  const aliases = await mailboxAliases(db, mailboxId);
  const from = replyAlias(source, mailboxAddress, aliases);
  const ownAddress = from?.address ?? mailboxAddress;

  const plan = buildReplyPlan(
    [mailboxAddress, ...aliases.map((alias) => alias.address)],
    source
  );

  return { from, ownAddress, plan };
}
