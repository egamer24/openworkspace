/** What every JMAP method shares: the request and its accounts, back-references, argument parsing and method errors. */
import {
  describeIssues,
  hashToken,
  issueProperties,
} from "@open-workspace/core/module";
import type { Issue } from "@open-workspace/core/module";
import { z } from "zod";

import { MAIL_ORGANIZE_SCOPE, MAIL_SEND_SCOPE } from "../../shared/permissions";
import type { composeSchema } from "../mail/schemas";
import type { PushVapid } from "./push";

export const CORE = "urn:ietf:params:jmap:core";
export const MAX_OBJECTS = 500;
export const MAX_CALLS = 32;

export type JmapAccount = {
  id: string;
  address: string;
  displayName: string;
  ownerUserId: string | null;
  isPrimary: boolean;
  canSend: boolean;
  isPersonal: boolean;
};

export function accountRights(owner: JmapAccount, scopes: readonly string[]) {
  return {
    organize: scopes.includes(MAIL_ORGANIZE_SCOPE),
    submit: owner.canSend && scopes.includes(MAIL_SEND_SCOPE),
  };
}

/** Clients refresh the session when the accounts or their advertised rights change. */
export function sessionState(
  accounts: JmapAccount[],
  scopes: readonly string[],
  vapidKey: string | null
) {
  return hashToken(JSON.stringify([accounts, [...scopes].sort(), vapidKey]));
}

export type JmapContext = {
  env: Env;
  user: { id: string; name: string };
  /** The OAuth client the token was issued to; push subscriptions belong to it. */
  clientId: string;
  /** The token's mail scopes; each method needs its own (`scopes` of its definition). */
  scopes: readonly string[];
  /** Signs pushes to Web Push services; null when push is not configured. */
  vapid: PushVapid | null;
  accounts: JmapAccount[];
  requestUrl: string;
};

export type Json = z.core.util.JSONType;

export type JsonObject = Record<string, Json>;

/** RFC 8620 §3.3: a request is the capabilities it uses and its method calls. */
export const jmapRequestSchema = z.object({
  using: z.array(z.string()),
  methodCalls: z.array(
    z.tuple([z.string(), z.record(z.string(), z.json()), z.string()])
  ),
  createdIds: z.record(z.string(), z.string()).optional(),
});

export type JmapRequest = z.output<typeof jmapRequestSchema>;

export type Invocation = [string, JsonObject, string];

/** A request-level error (RFC 8620 §3.6.1), answered as a problem document. */
export class JmapError extends Error {
  constructor(
    readonly type: string,
    message: string
  ) {
    super(message);
  }
}

/** The method-level errors (RFC 8620 §3.6.2, RFC 8621) these methods answer with. */
const methodErrorTypes = z.enum([
  "accountNotFound",
  "anchorNotFound",
  "cannotCalculateChanges",
  "forbidden",
  "invalidArguments",
  "invalidResultReference",
  "requestTooLarge",
  "stateMismatch",
  "tooManyChanges",
  "unknownMethod",
  "unsupportedFilter",
  "unsupportedSort",
]);

type MethodErrorType = z.output<typeof methodErrorTypes>;

/** A method-level error, answered in place of the method's response. */
export class MethodError extends Error {
  constructor(
    readonly type: MethodErrorType,
    message?: string
  ) {
    super(message ?? type);
  }
}

/** Uploaded blobs are named after their upload: `upl~<upload id>`. */
export const UPLOAD_BLOB = /^upl~(upl_[a-f0-9]{32})$/u;

export const ATTACHMENT_BLOB = /^att~([^~]+)~([^~]+)$/u;

/**
 * A draft from Email/set create; it lives only for the request that sends
 * it. It holds the message as the mail app's composer would send it.
 */
export type Draft = {
  accountId: string;
  compose: z.output<typeof composeSchema>;
  /** The message it answers, as Message-IDs (inReplyTo) or a kept draft's source. */
  answers: { messageIds: string[]; emailId: string | null };
};

/** The Email property a composer field comes from. */
function draftProperty(field: string) {
  if (field === "bodyText") return "textBody";

  if (field === "bodyHtml") return "htmlBody";

  return field;
}

/**
 * A composer issue, at the Email property it is about. Issues about the
 * message as a whole are about its recipients.
 */
export function draftIssue(issue: Issue) {
  const [field = "to", ...rest] = issue.path;

  return { ...issue, path: [draftProperty(String(field)), ...rest] };
}

export type RequestState = {
  context: JmapContext;
  responses: Invocation[];
  createdIds: Map<string, string>;
  drafts: Map<string, Draft>;
  /** Responses a method adds after its own, e.g. an implicit Email/set. */
  after: Invocation[];
};

/** Arrays and objects are the JSON values a pointer steps into. */
export function isJsonObject(value: Json): value is JsonObject {
  return Object(value) === value && !Array.isArray(value);
}

// ---------------------------------------------------------------- references

/**
 * RFC 8620 §3.7: a JSON Pointer where `*` maps over an array. A typed
 * variable, as the recursion needs its result type.
 */
const evaluatePointer: (value: Json, path: string) => Json = (value, path) => {
  if (path === "") return value;

  const [head = "", ...rest] = path
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));

  const tail = rest.length ? `/${rest.join("/")}` : "";

  if (Array.isArray(value)) {
    if (head === "*") {
      return value.flatMap((item) => {
        const result = evaluatePointer(item, tail);

        return Array.isArray(result) ? result : [result];
      });
    }

    const item = /^\d+$/u.test(head) ? value[Number(head)] : undefined;

    if (item !== undefined) return evaluatePointer(item, tail);
  } else if (isJsonObject(value) && Object.hasOwn(value, head)) {
    const property = value[head];

    if (property !== undefined) return evaluatePointer(property, tail);
  }

  throw new MethodError(
    "invalidResultReference",
    `Path ${path} does not resolve`
  );
};

const resultReference = z.object({
  resultOf: z.string(),
  name: z.string(),
  path: z.string(),
});

export function resolveReferences(state: RequestState, args: JsonObject) {
  const resolved: JsonObject = {};

  for (const [key, value] of Object.entries(args)) {
    if (!key.startsWith("#")) {
      resolved[key] = value;
      continue;
    }

    const name = key.slice(1);

    if (Object.hasOwn(args, name)) {
      throw new MethodError(
        "invalidArguments",
        `Both ${name} and #${name} given`
      );
    }

    const reference = resultReference.safeParse(value);

    if (!reference.success) {
      throw new MethodError(
        "invalidResultReference",
        describeIssues(reference.error.issues)
      );
    }

    const { resultOf, name: methodName, path } = reference.data;

    const source = state.responses.find(
      ([response, , callId]) => callId === resultOf && response === methodName
    );

    if (!source) {
      throw new MethodError(
        "invalidResultReference",
        `No ${methodName} result for ${resultOf}`
      );
    }

    resolved[name] = evaluatePointer(source[1], path);
  }

  return resolved;
}

// ---------------------------------------------------------------- arguments

/**
 * Adds an issue that answers the method with `type` instead of
 * invalidArguments: the arguments are well formed, but ask for something
 * this server does not do.
 */
export function methodIssue(
  context: z.RefinementCtx,
  type: MethodErrorType,
  message: string
) {
  context.addIssue({ code: "custom", message, params: { methodError: type } });
}

/** The method error an issue asks for, from `methodIssue`. */
function issueMethodError(issue: Issue) {
  if (issue.code !== "custom") return null;
  const type = methodErrorTypes.safeParse(issue.params?.methodError);

  return type.success ? type.data : null;
}

/** A method's arguments, or the method error that answers them (RFC 8620 §3.6.2). */
export function parseArguments<Schema extends z.ZodType>(
  schema: Schema,
  args: JsonObject
) {
  const parsed = schema.safeParse(args);

  if (parsed.success) return parsed.data;
  const { issues } = parsed.error;

  for (const issue of issues) {
    const type = issueMethodError(issue);

    if (type) throw new MethodError(type, issue.message);
  }

  throw new MethodError("invalidArguments", describeIssues(issues));
}

export const accountId = z.string();

/** Ids of objects to fetch or change; more than a request may hold is requestTooLarge. */
export const idList = z.array(z.string()).superRefine((ids, context) => {
  if (ids.length > MAX_OBJECTS) {
    methodIssue(context, "requestTooLarge", `At most ${MAX_OBJECTS} ids`);
  }
});

export const properties = z.array(z.string()).nullish();

/** RFC 8620 §1.4 UTCDate; an offset is accepted too. */
export const utcDate = z.iso.datetime({ offset: true });

/** Objects to create or patches to apply, each checked on its own (SetError per id). */
export const setObjects = z.record(z.string(), z.json()).nullish();

export const changesArguments = z.object({
  accountId,
  sinceState: z.string(),
  maxChanges: z.number().int().positive().nullish(),
});

/** A SetError for an object whose properties failed `issues` (RFC 8620 §5.3). */
export function invalidProperties(
  issues: readonly Issue[],
  options: { topLevel?: boolean } = {}
) {
  const names = issueProperties(issues, options);

  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") names.push(...issue.keys);
  }

  return {
    type: "invalidProperties",
    properties: [...new Set(names)],
    description: describeIssues(issues),
  };
}

/** A failed step's SetError, beside the results it would have given. */
export function setError(error: JsonObject) {
  return { error };
}

/** The `created`/`updated`/`not…` map of a /set response: null when empty. */
export function setResult<Value extends Json>(entries: Map<string, Value>) {
  return entries.size ? Object.fromEntries(entries) : null;
}

// ------------------------------------------------------------------ helpers

/** The id a creation id stands for. */
export function createdId(state: RequestState, creationId: string) {
  return state.createdIds.get(creationId);
}

export function account(state: RequestState, id: string) {
  const found = state.context.accounts.find((item) => item.id === id);

  if (!found) throw new MethodError("accountNotFound");

  return found;
}

export function pick<Value extends Json>(
  object: Record<string, Value>,
  wanted: readonly string[] | null | undefined
) {
  if (!wanted) return object;

  return Object.fromEntries(
    Object.entries(object).filter(
      ([key]) => key === "id" || wanted.includes(key)
    )
  );
}

export const addresses = (
  list: { address: string; name?: string | null }[] | null | undefined
) =>
  list?.length
    ? list.map((item) => ({ name: item.name || null, email: item.address }))
    : null;
