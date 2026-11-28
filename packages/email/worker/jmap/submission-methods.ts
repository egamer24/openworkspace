/** Thread/get, Identity/get and EmailSubmission/set: sending drafts. */
import { z } from "zod";

import { composeSchema } from "../mail/schemas";
import { sendMessage } from "../mail/send-message";
import { mailboxStub } from "../mailbox";
import { isStoredDraftId, replySource } from "./drafts";
import { emailSet } from "./email-methods";
import type {
  Draft,
  JmapAccount,
  JsonObject,
  RequestState,
} from "./method-core";
import {
  MethodError,
  account,
  accountId,
  createdId,
  draftIssue,
  idList,
  invalidProperties,
  setError,
  pick,
  properties,
  setObjects,
  setResult,
} from "./method-core";

// --------------------------------------------------- threads and identities

export const threadGetArguments = z.object({ accountId, ids: idList });

export async function threadGet(
  state: RequestState,
  args: z.output<typeof threadGetArguments>
) {
  const owner = account(state, args.accountId);

  const result = await mailboxStub(state.context.env, owner.id).jmapThreads(
    args.ids,
    state.context.user.id
  );

  const threads = new Map(
    result.threads.map((thread) => [thread.id, thread.emailIds])
  );

  return {
    accountId: owner.id,
    state: result.state,
    list: args.ids.flatMap((id) => {
      const emailIds = threads.get(id);

      return emailIds ? [{ id, emailIds }] : [];
    }),
    notFound: args.ids.filter((id) => !threads.has(id)),
  };
}

export const identityGetArguments = z.object({
  accountId,
  ids: idList.nullish(),
  properties,
});

export function identityGet(
  state: RequestState,
  args: z.output<typeof identityGetArguments>
) {
  const owner = account(state, args.accountId);

  const list = owner.canSend
    ? [
        {
          id: owner.id,
          name: owner.displayName,
          email: owner.address,
          replyTo: null,
          bcc: null,
          textSignature: "",
          htmlSignature: "",
          mayDelete: false,
        },
      ]
    : [];

  const ids = args.ids ?? list.map((identity) => identity.id);

  return {
    accountId: owner.id,
    state: "1",
    list: list.flatMap((identity) =>
      ids.includes(identity.id) ? [pick(identity, args.properties)] : []
    ),
    notFound: ids.filter((id) => id !== owner.id || !owner.canSend),
  };
}

const submissionCreate = z.object({
  emailId: z.string(),
  identityId: z.string().optional(),
  // The transport derives its SMTP envelope from the message headers.
  envelope: z
    .null({ error: "Custom delivery envelopes are not supported" })
    .optional(),
});

export const submissionSetArguments = z.object({
  accountId,
  create: setObjects,
  onSuccessDestroyEmail: z.array(z.string()).nullish(),
  onSuccessUpdateEmail: setObjects,
});

const notADraft = {
  type: "invalidProperties",
  properties: ["emailId"],
  description:
    "Send a draft, or an email created by Email/set earlier in the same request",
};

/** A UUID that `name` always gives (its SHA-256, shaped as a version-5-like UUID). */
async function stableUuid(name: string) {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name))
  ).slice(0, 16);

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0"));

  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10, 16),
  ]
    .map((part) => part.join(""))
    .join("-");
}

/**
 * A kept draft as a message to send, checked as the composer's would be.
 * Replies and forwards started in the web app depend on the message they
 * answer, so they are sent from there.
 */
async function storedDraftMessage(
  state: RequestState,
  owner: JmapAccount,
  id: string
) {
  const stored = await mailboxStub(state.context.env, owner.id).getDraft(
    state.context.user.id,
    id
  );

  if (!stored) return setError(notADraft);

  if (stored.kind !== "compose") {
    return setError({
      ...notADraft,
      description:
        "Replies and forwards saved in the web app are sent from the web app",
    });
  }

  const compose = composeSchema.safeParse({
    // The same draft, sent again (a client retrying a slow send), is the
    // same request: it is sent once.
    draftId: stored.id,
    draftVersion: stored.version,
    requestId: await stableUuid(`jmap-draft:${stored.id}:${stored.version}`),
    mailboxId: owner.id,
    to: stored.to,
    cc: stored.cc,
    bcc: stored.bcc,
    replyTo: stored.replyTo ?? undefined,
    subject: stored.subject,
    bodyText: stored.bodyText,
    bodyHtml: stored.bodyHtml ?? undefined,
    attachments: stored.attachments.map((file) => ({
      uploadId: file.uploadId,
      disposition: file.disposition,
      contentId: file.contentId ?? undefined,
    })),
  });

  if (!compose.success) {
    return setError(
      invalidProperties(compose.error.issues.map(draftIssue), {
        topLevel: true,
      })
    );
  }

  return {
    draft: {
      accountId: owner.id,
      compose: compose.data,
      answers: { messageIds: [], emailId: stored.sourceEmailId },
    },
  };
}

/**
 * Sends a draft as the account, as the app sends a new message
 * (sendMessage); a failure is the reason it was not sent. A reply joins the
 * conversation it answers from the alias the message came through. The
 * client wrote the quote and any signature: none is added.
 */
async function sendDraft(
  state: RequestState,
  owner: JmapAccount,
  draft: Draft
) {
  try {
    return await sendMessage({
      env: state.context.env,
      requestUrl: state.context.requestUrl,
      sender: state.context.user,
      keepDraft: true,
      mailbox: owner,
      request: {
        kind: "new",
        message: draft.compose,
        answers: await replySource(state, owner, draft.answers),
      },
    });
  } catch (error) {
    return {
      error:
        error instanceof Error
          ? error.message
          : "The message could not be sent",
    };
  }
}

export async function submissionSet(
  state: RequestState,
  args: z.output<typeof submissionSetArguments>,
  callId: string
) {
  const owner = account(state, args.accountId);

  if (!owner.canSend) {
    throw new MethodError("forbidden", "This account cannot send");
  }

  const created = new Map<string, JsonObject>();
  const notCreated = new Map<string, JsonObject>();
  const sentDrafts = new Map<string, { emailId: string; version?: number }>();

  for (const [creationId, input] of Object.entries(args.create ?? {})) {
    const parsed = submissionCreate.safeParse(input);

    if (!parsed.success) {
      notCreated.set(creationId, invalidProperties(parsed.error.issues));
      continue;
    }

    const submission = parsed.data;

    const emailId = submission.emailId.startsWith("#")
      ? createdId(state, submission.emailId.slice(1))
      : submission.emailId;

    const sendable =
      emailId !== undefined && isStoredDraftId(emailId)
        ? // oxlint-disable-next-line eslint/no-await-in-loop -- submissions send mail in the order the client gave them
          await storedDraftMessage(state, owner, emailId)
        : {
            draft:
              emailId === undefined ? undefined : state.drafts.get(emailId),
          };

    if ("error" in sendable) {
      notCreated.set(creationId, sendable.error);
      continue;
    }

    const { draft } = sendable;

    if (emailId === undefined || !draft || draft.accountId !== owner.id) {
      notCreated.set(creationId, notADraft);
      continue;
    }

    if (
      submission.identityId !== undefined &&
      submission.identityId !== owner.id
    ) {
      notCreated.set(creationId, {
        type: "invalidProperties",
        properties: ["identityId"],
        description: "Unknown identity",
      });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- submissions send mail in the order the client gave them
    const sent = await sendDraft(state, owner, draft);

    if ("error" in sent) {
      notCreated.set(creationId, {
        type: "forbiddenToSend",
        description: sent.error,
      });
      continue;
    }

    if (sent.email.transportState !== "submitted") {
      notCreated.set(creationId, {
        type: "serverFail",
        description:
          sent.email.transportState === "failed"
            ? sent.email.transportError ||
              "The message could not be prepared for sending"
            : "Submission was not confirmed. Check Sent before trying again.",
      });
      continue;
    }

    const id = `sub-${sent.email.id}`;
    state.createdIds.set(creationId, id);
    sentDrafts.set(id, { emailId, version: draft.compose.draftVersion });
    created.set(creationId, {
      id,
      threadId: sent.email.conversationId,
      emailId: sent.email.id,
      sendAt: new Date().toISOString(),
      undoStatus: "final",
    });
  }

  // Follow-ups address submissions. Only a successful submission in this call
  // can name the draft to pass to Email/set.
  const submittedVersions = new Map<string, number>();

  function submittedDraft(reference: string) {
    const id = reference.startsWith("#")
      ? createdId(state, reference.slice(1))
      : reference;

    const draft = id === undefined ? undefined : sentDrafts.get(id);

    if (draft?.version !== undefined) {
      submittedVersions.set(draft.emailId, draft.version);
    }

    return draft?.emailId;
  }

  const update = Object.fromEntries(
    Object.entries(args.onSuccessUpdateEmail ?? {}).flatMap(([ref, patch]) => {
      const id = submittedDraft(ref);

      return id === undefined ? [] : [[id, patch] as const];
    })
  );

  const destroy = (args.onSuccessDestroyEmail ?? []).flatMap((ref) => {
    const submitted = submittedDraft(ref);

    return submitted ? [submitted] : [];
  });

  if (Object.keys(update).length || destroy.length) {
    const result = await emailSet(
      state,
      {
        accountId: owner.id,
        update,
        destroy,
      },
      submittedVersions
    );

    state.after.push(["Email/set", result, callId]);
  }

  return {
    accountId: owner.id,
    oldState: "1",
    newState: "1",
    created: setResult(created),
    notCreated: setResult(notCreated),
    updated: null,
    destroyed: null,
    notUpdated: null,
    notDestroyed: null,
  };
}
