/** JMAP's methods by name, and running one request's method calls in order. */
import { z } from "zod";

import {
  MAIL_ORGANIZE_SCOPE,
  MAIL_READ_SCOPE,
  MAIL_SEND_SCOPE,
} from "../../shared/permissions";
import { mailboxStub } from "../mailbox";
import {
  emailGet,
  emailGetArguments,
  emailQuery,
  emailQueryArguments,
  emailQueryChanges,
  emailQueryChangesArguments,
  emailSet,
  emailSetArguments,
  emailSetScopes,
} from "./email-methods";
import { emailImport, emailImportArguments } from "./import-methods";
import {
  mailboxGet,
  mailboxGetArguments,
  mailboxQuery,
  mailboxQueryArguments,
} from "./mailbox-methods";
import type {
  Invocation,
  JmapContext,
  JmapRequest,
  JsonObject,
  RequestState,
} from "./method-core";
import {
  CORE,
  JmapError,
  MAX_CALLS,
  MethodError,
  account,
  accountId,
  changesArguments,
  idList,
  parseArguments,
  resolveReferences,
  sessionState,
} from "./method-core";
import {
  pushSubscriptionGet,
  pushSubscriptionGetArguments,
  pushSubscriptionSet,
  pushSubscriptionSetArguments,
} from "./push-subscription-methods";
import {
  identityGet,
  identityGetArguments,
  submissionSet,
  submissionSetArguments,
  threadGet,
  threadGetArguments,
} from "./submission-methods";

// ----------------------------------------------------------------- dispatch

type MethodHandler = (
  state: RequestState,
  args: JsonObject,
  callId: string
) => JsonObject | Promise<JsonObject>;

/**
 * A method: its arguments' schema, the mail scopes a call needs (each
 * method needs its own), and what it does with the parsed arguments.
 */
function method<Schema extends z.ZodType>(definition: {
  arguments: Schema;
  scopes: (args: z.output<Schema>) => readonly string[];
  run: (
    state: RequestState,
    args: z.output<Schema>,
    callId: string
  ) => JsonObject | Promise<JsonObject>;
}) {
  return ((state, raw, callId) => {
    const args = parseArguments(definition.arguments, raw);

    const missing = definition
      .scopes(args)
      .filter((scope) => !state.context.scopes.includes(scope));

    if (missing.length) {
      throw new MethodError(
        "forbidden",
        `This token was not given ${missing.join(", ")}`
      );
    }

    return definition.run(state, args, callId);
  }) satisfies MethodHandler;
}

const reading = () => [MAIL_READ_SCOPE];

/**
 * Foo/changes from the mailbox's change log, for the types that share its
 * one state; a state it can't answer from makes the client resync.
 */
const changesMethod = (type: "Email" | "Thread" | "Mailbox") =>
  method({
    arguments: changesArguments,
    scopes: reading,
    run: async (state, args) => {
      const owner = account(state, args.accountId);

      const changes = await mailboxStub(
        state.context.env,
        owner.id
      ).jmapChanges({
        type,
        sinceState: args.sinceState,
        userId: state.context.user.id,
        maxChanges: args.maxChanges ?? null,
      });

      if (!changes) throw new MethodError("cannotCalculateChanges");
      const { emailsChanged: _counts, ...answer } = changes;

      // Mailbox/changes also says which properties changed: any of them.
      return type === "Mailbox"
        ? { accountId: owner.id, ...answer, updatedProperties: null }
        : { accountId: owner.id, ...answer };
    },
  });

const methods = new Map<string, MethodHandler>([
  [
    "Core/echo",
    method({
      arguments: z.record(z.string(), z.json()),
      scopes: () => [],
      run: (_state, args) => args,
    }),
  ],
  [
    "Mailbox/get",
    method({
      arguments: mailboxGetArguments,
      scopes: reading,
      run: mailboxGet,
    }),
  ],
  [
    "Mailbox/query",
    method({
      arguments: mailboxQueryArguments,
      scopes: reading,
      run: mailboxQuery,
    }),
  ],
  ["Mailbox/changes", changesMethod("Mailbox")],
  [
    "Email/query",
    method({
      arguments: emailQueryArguments,
      scopes: reading,
      run: emailQuery,
    }),
  ],
  [
    "Email/get",
    method({ arguments: emailGetArguments, scopes: reading, run: emailGet }),
  ],
  [
    "Email/set",
    method({
      arguments: emailSetArguments,
      scopes: emailSetScopes,
      run: (state, args) => emailSet(state, args),
    }),
  ],
  [
    "Email/import",
    method({
      arguments: emailImportArguments,
      scopes: () => [MAIL_ORGANIZE_SCOPE],
      run: emailImport,
    }),
  ],
  ["Email/changes", changesMethod("Email")],
  [
    "Email/queryChanges",
    method({
      arguments: emailQueryChangesArguments,
      scopes: reading,
      run: emailQueryChanges,
    }),
  ],
  [
    "Thread/get",
    method({ arguments: threadGetArguments, scopes: reading, run: threadGet }),
  ],
  ["Thread/changes", changesMethod("Thread")],
  [
    "SearchSnippet/get",
    method({
      arguments: z.object({ accountId, emailIds: idList }),
      scopes: reading,
      run: (state, args) => ({
        accountId: account(state, args.accountId).id,
        list: args.emailIds.map((emailId) => ({
          emailId,
          subject: null,
          preview: null,
        })),
        notFound: [],
      }),
    }),
  ],
  [
    "Identity/get",
    method({
      arguments: identityGetArguments,
      scopes: reading,
      run: identityGet,
    }),
  ],
  [
    "EmailSubmission/set",
    method({
      arguments: submissionSetArguments,
      scopes: () => [MAIL_SEND_SCOPE],
      run: submissionSet,
    }),
  ],
  [
    "PushSubscription/get",
    method({
      arguments: pushSubscriptionGetArguments,
      scopes: reading,
      run: pushSubscriptionGet,
    }),
  ],
  [
    "PushSubscription/set",
    method({
      arguments: pushSubscriptionSetArguments,
      scopes: reading,
      run: pushSubscriptionSet,
    }),
  ],
]);

/** RFC 8620 §3.4. */
type JmapResponse = {
  methodResponses: Invocation[];
  createdIds?: Record<string, string>;
  sessionState: string;
};

/** Runs a parsed request's method calls (RFC 8620 §3.3). */
export async function runJmapRequest(
  context: JmapContext,
  request: JmapRequest
) {
  if (!request.using.includes(CORE)) {
    throw new JmapError(
      "urn:ietf:params:jmap:error:unknownCapability",
      `${CORE} is required`
    );
  }

  if (request.methodCalls.length > MAX_CALLS) {
    throw new JmapError(
      "urn:ietf:params:jmap:error:limit",
      `At most ${MAX_CALLS} method calls per request`
    );
  }

  const state: RequestState = {
    context,
    responses: [],
    createdIds: new Map(Object.entries(request.createdIds ?? {})),
    drafts: new Map(),
    after: [],
  };

  for (const [name, rawArgs, callId] of request.methodCalls) {
    const handler = methods.get(name);

    try {
      if (!handler) throw new MethodError("unknownMethod");

      // oxlint-disable-next-line eslint/no-await-in-loop -- a call may reference the results of earlier ones (RFC 8620 §3.7), so calls run in order
      const result = await handler(
        state,
        resolveReferences(state, rawArgs),
        callId
      );

      state.responses.push([name, result, callId], ...state.after.splice(0));
    } catch (error) {
      // A call that failed unexpectedly answers serverFail (RFC 8620
      // §3.6.2), so the answers to earlier calls, a sent message's among
      // them, still reach the client and it doesn't send it again.
      state.after.splice(0);

      if (!(error instanceof MethodError)) {
        console.error(`JMAP ${name} failed`, error);
        state.responses.push(["error", { type: "serverFail" }, callId]);
        continue;
      }

      state.responses.push([
        "error",
        { type: error.type, description: error.message },
        callId,
      ]);
    }
  }

  const response: JmapResponse = {
    methodResponses: state.responses,
    sessionState: await sessionState(
      context.accounts,
      context.scopes,
      context.vapid?.publicKey ?? null
    ),
  };

  // Only a request that sent createdIds gets them back (§3.4).
  if (request.createdIds) {
    response.createdIds = Object.fromEntries(state.createdIds);
  }

  return response;
}
