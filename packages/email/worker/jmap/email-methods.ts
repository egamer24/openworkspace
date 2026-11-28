import { z } from "zod";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import { MAX_COMPOSER_ATTACHMENT_COUNT } from "../../shared/mail";
import { MAIL_ORGANIZE_SCOPE, MAIL_SEND_SCOPE } from "../../shared/permissions";
import { storeDraft } from "../mail/draft-routes";
/** Email/get, Email/query, Email/queryChanges and Email/set: reading, filing and keeping drafts. */
import { draftSenderResolver, mailboxDraftSenders } from "../mail/draft-sender";
import { messageText, separateHtmlQuote } from "../mail/outbound-content";
import { plainBody } from "../mail/plain-body";
import { composeSchema, saveDraftSchema } from "../mail/schemas";
import { shareSpamVerdicts } from "../mail/workspace-safety";
import { mailboxStub } from "../mailbox";
import type { JmapEmailRow, JmapDraftRow } from "../mailbox/jmap-email-rows";
import type { MailboxChange } from "../mailbox/jmap-placement";
import type { JmapEmailFilter } from "../mailbox/jmap-store";
import { draftAttachment, prepareDraftAttachments } from "./attachment-blobs";
import { draftContent } from "./draft-content";
import {
  draftHeaders,
  isStoredDraftId,
  moveDraftToSent,
  replySource,
} from "./drafts";
import { draftHtmlPart, emailBody, storedHtmlPart } from "./email-body";
import type {
  JmapAccount,
  Json,
  JsonObject,
  RequestState,
} from "./method-core";
import {
  MAX_OBJECTS,
  MethodError,
  account,
  accountId,
  addresses,
  draftIssue,
  idList,
  invalidProperties,
  setError,
  isJsonObject,
  methodIssue,
  pick,
  properties,
  setObjects,
  setResult,
  utcDate,
} from "./method-core";

// -------------------------------------------------------------------- email

/** The FilterCondition properties (RFC 8621 §4.4.1) Email/query supports. */
const emailCondition = {
  inMailbox: z.string().optional(),
  inMailboxOtherThan: z.array(z.string()).optional(),
  before: utcDate.transform((date) => Date.parse(date)).optional(),
  after: utcDate.transform((date) => Date.parse(date)).optional(),
  text: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  subject: z.string().optional(),
  hasKeyword: z.string().optional(),
  notKeyword: z.string().optional(),
  hasAttachment: z.boolean().optional(),
};

const emailConditionKeys = Object.keys(emailCondition);

/**
 * An Email/query filter, flattened into one condition. Other conditions,
 * operators than AND, and keywords than $seen are valid JMAP the store
 * cannot answer: unsupportedFilter.
 */
const emailFilter: z.ZodType<JmapEmailFilter> = z.lazy(() =>
  z
    .record(z.string(), z.unknown())
    .superRefine((filter, context) => {
      const allowed = Object.hasOwn(filter, "operator")
        ? ["operator", "conditions"]
        : emailConditionKeys;

      const unsupported = Object.keys(filter).filter(
        (key) => !allowed.includes(key)
      );

      if (unsupported.length) {
        methodIssue(
          context,
          "unsupportedFilter",
          `Unsupported filter: ${unsupported.join(", ")}`
        );
      }
    })
    .pipe(
      z.object({
        operator: z.enum(["AND", "OR", "NOT"]).optional(),
        conditions: z.array(emailFilter).optional(),
        ...emailCondition,
      })
    )
    .superRefine((filter, context) => {
      if (filter.operator && filter.operator !== "AND") {
        methodIssue(
          context,
          "unsupportedFilter",
          "Only AND filters are supported"
        );
      }

      if (filter.operator && !filter.conditions) {
        context.addIssue({
          code: "custom",
          path: ["conditions"],
          message: "A filter operator needs conditions",
        });
      }

      for (const keyword of [filter.hasKeyword, filter.notKeyword]) {
        if (
          keyword !== undefined &&
          keyword !== "$seen" &&
          keyword !== "$draft"
        ) {
          methodIssue(
            context,
            "unsupportedFilter",
            "Only the $seen and $draft keywords are supported"
          );
        }
      }
    })
    .transform(({ operator, conditions, ...condition }, context) => {
      if (!operator) return condition;
      // AND: every condition holds. They become one filter, which holds one
      // value per property: two that differ can't both be asked.
      const merged: JmapEmailFilter = {};

      for (const part of conditions ?? []) {
        const had = new Map(Object.entries(merged));

        const clash = Object.entries(part).find(
          ([key, value]) =>
            had.has(key) &&
            JSON.stringify(had.get(key)) !== JSON.stringify(value)
        );

        if (clash) {
          methodIssue(
            context,
            "unsupportedFilter",
            `AND with two different ${clash[0]} conditions is not supported`
          );
        }

        Object.assign(merged, part);
      }

      return merged;
    })
);

const emailComparator = z
  .object({
    property: z.string(),
    isAscending: z.boolean().default(true),
    collation: z.string().optional(),
  })
  .superRefine((comparator, context) => {
    if (!["receivedAt", "sentAt"].includes(comparator.property)) {
      methodIssue(
        context,
        "unsupportedSort",
        "Emails sort by receivedAt or sentAt"
      );
    }
  });

export const emailQueryArguments = z.object({
  accountId,
  filter: emailFilter.nullish(),
  sort: z.array(emailComparator).nullish(),
  calculateTotal: z.boolean().nullish(),
  position: z.number().int().nullish(),
  anchor: z.string().nullish(),
  anchorOffset: z.number().int().nullish(),
  limit: z.number().int().min(0).nullish(),
  collapseThreads: z.boolean().nullish(),
});

function queryDraftSenders(
  env: Env,
  owner: JmapAccount,
  filter: JmapEmailFilter | null | undefined
) {
  return (filter?.from || filter?.text) &&
    (!filter.inMailbox || filter.inMailbox === DRAFTS_FOLDER_ID)
    ? mailboxDraftSenders(env.DB, owner)
    : undefined;
}

export async function emailQuery(
  state: RequestState,
  args: z.output<typeof emailQueryArguments>
) {
  const owner = account(state, args.accountId);
  const limit = Math.min(MAX_OBJECTS, args.limit ?? 100);

  const result = await mailboxStub(state.context.env, owner.id).jmapQueryEmails(
    {
      userId: state.context.user.id,
      draftSenders: await queryDraftSenders(
        state.context.env,
        owner,
        args.filter
      ),
      filter: args.filter ?? {},
      sort: args.sort ?? [],
      calculateTotal: args.calculateTotal === true,
      position: args.position ?? 0,
      anchor: args.anchor ?? null,
      anchorOffset: args.anchorOffset ?? 0,
      limit,
      collapseThreads: args.collapseThreads === true,
    }
  );

  if (!result) throw new MethodError("anchorNotFound");

  return {
    accountId: owner.id,
    queryState: result.state,
    canCalculateChanges: true,
    position: result.position,
    ids: result.ids,
    ...(result.total !== null && { total: result.total }),
    limit,
  };
}

export const emailQueryChangesArguments = z.object({
  accountId,
  filter: emailFilter.nullish(),
  sort: z.array(emailComparator).nullish(),
  sinceQueryState: z.string(),
  maxChanges: z.number().int().positive().nullish(),
  // A hint the server may ignore (RFC 8620 §5.6); every change is listed.
  upToId: z.string().nullish(),
  calculateTotal: z.boolean().nullish(),
  collapseThreads: z.boolean().nullish(),
});

/**
 * Email/queryChanges: what to remove from and add to a query's results to
 * bring them from `sinceQueryState` to now (mailbox/index.ts,
 * jmapQueryChanges).
 */
export async function emailQueryChanges(
  state: RequestState,
  args: z.output<typeof emailQueryChangesArguments>
) {
  const owner = account(state, args.accountId);

  const changes = await mailboxStub(
    state.context.env,
    owner.id
  ).jmapQueryChanges({
    userId: state.context.user.id,
    draftSenders: await queryDraftSenders(
      state.context.env,
      owner,
      args.filter
    ),
    filter: args.filter ?? {},
    sort: args.sort ?? [],
    collapseThreads: args.collapseThreads === true,
    sinceQueryState: args.sinceQueryState,
    calculateTotal: args.calculateTotal === true,
  });

  if (!changes) throw new MethodError("cannotCalculateChanges");

  if (
    args.maxChanges &&
    changes.removed.length + changes.added.length > args.maxChanges
  ) {
    throw new MethodError("tooManyChanges");
  }

  const response: JsonObject = {
    accountId: owner.id,
    oldQueryState: args.sinceQueryState,
    newQueryState: changes.state,
    removed: changes.removed,
    added: changes.added,
  };

  if (changes.total !== null) response.total = changes.total;

  return response;
}

const defaultEmailProperties = [
  "id",
  "blobId",
  "threadId",
  "mailboxIds",
  "keywords",
  "size",
  "receivedAt",
  "messageId",
  "inReplyTo",
  "references",
  "sender",
  "from",
  "to",
  "cc",
  "bcc",
  "replyTo",
  "subject",
  "sentAt",
  "hasAttachment",
  "preview",
  "bodyValues",
  "textBody",
  "htmlBody",
  "attachments",
];

export const emailGetArguments = z.object({
  accountId,
  ids: idList.nullish(),
  properties,
  fetchTextBodyValues: z.boolean().nullish(),
  fetchHTMLBodyValues: z.boolean().nullish(),
  fetchAllBodyValues: z.boolean().nullish(),
  maxBodyValueBytes: z.number().int().min(0).nullish(),
});

type EmailGetArguments = z.output<typeof emailGetArguments>;

/** Message-IDs as JMAP gives them: without the angle brackets they are stored with (RFC 8621 §4.1.3). */
function jmapMessageIds(ids: readonly string[]) {
  return ids.map((id) => id.replaceAll(/^<|>$/gu, ""));
}

/**
 * One of the person's drafts as an Email in the drafts mailbox, with the
 * $draft keyword.
 */
async function draftEmailObject(
  env: Env,
  sender: Pick<JmapAccount, "address" | "displayName">,
  draft: JmapDraftRow,
  args: EmailGetArguments
) {
  const content = await draftContent(env.MAIL_STORAGE, draft);
  const text = content.bodyText;
  const html = draftHtmlPart(content.bodyHtml ?? null, args);

  const attachments = content.attachments.map((file) => ({
    partId: file.partId,
    blobId: file.blobId,
    size: file.size,
    name: file.filename,
    type: file.contentType,
    charset: null,
    disposition: file.disposition,
    cid: file.contentId,
  }));

  const wanted = args.properties ?? defaultEmailProperties;
  const headers = draftHeaders(sender, draft);
  const timestamp = headers.date?.toISOString() ?? null;

  return pick(
    {
      id: draft.id,
      blobId: `draft~${draft.id}`,
      // A thread of its own: Thread/get of its conversation lists only
      // what everyone with the mailbox sees.
      threadId: draft.id,
      mailboxIds: { [DRAFTS_FOLDER_ID]: true },
      keywords: { $draft: true, $seen: true },
      size:
        text.length + attachments.reduce((total, file) => total + file.size, 0),
      receivedAt: timestamp,
      messageId: headers.messageId,
      inReplyTo: headers.inReplyTo.length
        ? jmapMessageIds(headers.inReplyTo)
        : null,
      references: headers.references.length
        ? jmapMessageIds(headers.references)
        : null,
      sender: null,
      from: addresses(headers.from),
      to: addresses(headers.to),
      cc: addresses(headers.cc),
      bcc: addresses(headers.bcc),
      replyTo: addresses(headers.replyTo),
      subject: headers.subject,
      sentAt: timestamp,
      hasAttachment: attachments.some(
        (file) => file.disposition === "attachment"
      ),
      preview: wanted.includes("preview")
        ? plainBody(text, content.bodyHtml)
            .replaceAll(/\s+/gu, " ")
            .trim()
            .slice(0, 256)
        : "",
      ...emailBody(draft.id, text, html, attachments, args),
    },
    wanted
  );
}

async function emailObject(
  env: Env,
  row: JmapEmailRow,
  args: EmailGetArguments
) {
  const { email } = row;
  const raw = `raw~${email.id}`;

  const text = email.direction
    ? messageText({
        direction: email.direction,
        bodyText: email.bodyText ?? null,
        quotedText: email.quotedText ?? null,
      })
    : "";

  const wanted = args.properties ?? defaultEmailProperties;

  const html = email.bodyHtmlR2Key
    ? await storedHtmlPart(
        env.MAIL_STORAGE,
        email.bodyHtmlR2Key,
        args,
        separateHtmlQuote(email)
      )
    : null;

  const attachments = (email.attachmentsJson ?? []).map((attachment) => ({
    partId: `att-${attachment.id}`,
    blobId: `att~${email.id}~${attachment.id}`,
    size: attachment.size,
    name: attachment.filename,
    type: attachment.contentType,
    charset: null,
    disposition: attachment.disposition,
    cid: attachment.contentId,
  }));

  const timestamp = email.timelineAt?.toISOString() ?? null;
  const keywords: Record<string, true> = row.seen ? { $seen: true } : {};

  const object = {
    id: email.id,
    blobId: raw,
    threadId: email.conversationId ?? null,
    mailboxIds: Object.fromEntries(
      (row.mailboxIds ?? []).map((id) => [id, true])
    ),
    keywords,
    size: email.rawSize ?? 0,
    receivedAt: timestamp,
    messageId: email.messageIdHeader
      ? jmapMessageIds([email.messageIdHeader])
      : null,
    inReplyTo: email.inReplyToJson?.length
      ? jmapMessageIds(email.inReplyToJson)
      : null,
    references: email.referencesJson?.length
      ? jmapMessageIds(email.referencesJson)
      : null,
    sender: null,
    from: addresses(email.fromJson),
    to: addresses(email.toJson),
    cc: addresses(email.ccJson),
    bcc: addresses(email.bccJson),
    replyTo: addresses(email.replyToJson),
    subject: email.subject ?? null,
    sentAt: email.sentAt?.toISOString() ?? null,
    hasAttachment: attachments.some(
      (attachment) => attachment.disposition === "attachment"
    ),
    preview: email.preview ?? null,
    ...emailBody(email.id, text, html, attachments, args),
  };

  return pick(object, wanted);
}

export async function emailGet(state: RequestState, args: EmailGetArguments) {
  const owner = account(state, args.accountId);

  if (!args.ids) {
    throw new MethodError("requestTooLarge", "Ask for emails by id");
  }

  const { ids } = args;

  const result = await mailboxStub(state.context.env, owner.id).jmapEmails(
    state.context.user.id,
    ids,
    args.properties ?? defaultEmailProperties
  );

  const senderFor = draftSenderResolver(state.context.env, owner);

  const found = new Set([
    ...result.emails.map((row) => row.email.id),
    ...result.drafts.map((draft) => draft.id),
  ]);

  return {
    accountId: owner.id,
    state: result.state,
    list: [
      ...(await Promise.all(
        result.emails.map((row) => emailObject(state.context.env, row, args))
      )),
      ...(await Promise.all(
        result.drafts.map(async (draft) =>
          draftEmailObject(
            state.context.env,
            await senderFor(draft.replySenderSource),
            draft,
            args
          )
        )
      )),
    ],
    notFound: ids.filter((id) => !found.has(id)),
  };
}

/** A patch key is a JSON Pointer into the email (RFC 8620 §5.3). */
function patchPath(key: string) {
  return key
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
}

/** Keywords and mailboxIds map their names to true (RFC 8621 §4.1.1). */
export const trueSet = z.record(z.string(), z.literal(true));

/** One entry of a set: true adds it, null removes it. */
const setMember = z.literal(true).nullable();

/**
 * An Email/set update patch: the $seen keyword and the Mailboxes an email
 * is in are all that change.
 */
const emailPatch = z
  .record(z.string(), z.json())
  .transform((patch, context) => {
    let seen: boolean | undefined;
    let mailboxes: MailboxChange | undefined;

    const change = () => {
      mailboxes ??= { replace: null, add: [], remove: [] };

      return mailboxes;
    };

    for (const [key, value] of Object.entries(patch)) {
      const path = patchPath(key);

      const fail = (message: string) =>
        context.addIssue({ code: "custom", path, message, input: value });

      if (key === "keywords") {
        const keywords = trueSet.safeParse(value);

        if (!keywords.success) fail("keywords map keywords to true");
        else if (Object.keys(keywords.data).some((name) => name !== "$seen")) {
          fail("Only the $seen keyword is stored");
        } else seen = Object.hasOwn(keywords.data, "$seen");
      } else if (key === "keywords/$seen") {
        const member = setMember.safeParse(value);

        if (member.success) seen = member.data === true;
        else fail("A keyword is set to true or null");
      } else if (key.startsWith("keywords/")) {
        fail("Only the $seen keyword is stored");
      } else if (key === "mailboxIds") {
        const mailboxIds = trueSet.safeParse(value);

        if (mailboxIds.success) {
          change().replace = Object.keys(mailboxIds.data);
        } else fail("mailboxIds map Mailbox ids to true");
      } else if (key.startsWith("mailboxIds/")) {
        const member = setMember.safeParse(value);
        const id = key.slice("mailboxIds/".length);

        if (!member.success) fail("A mailbox is set to true or null");
        else if (member.data) change().add.push(id);
        else change().remove.push(id);
      } else {
        fail(`${key} cannot be changed`);
      }
    }

    return { seen, mailboxes };
  });

const draftAddress = z.object({
  name: z.string().nullish(),
  email: z.string(),
});

const draftAddresses = z
  .array(draftAddress)
  .nullish()
  .transform((list) => list?.map((item) => item.email) ?? []);

/** A body part of a draft names its value in bodyValues. */
const draftBodyPart = z
  .array(z.object({ partId: z.string() }))
  .max(1, "Only one body part per format is supported")
  .nullish();

/** An Email/set create object (RFC 8621 §4.6): a message to send in this request. */
const draftSchema = z
  .object({
    mailboxIds: trueSet
      .refine(
        (ids) =>
          Object.keys(ids).length === 1 && ids[DRAFTS_FOLDER_ID] === true,
        "Create in Drafts or use Email/import for another mailbox"
      )
      .optional(),
    from: z.array(draftAddress).length(1).nullish(),
    to: draftAddresses,
    cc: draftAddresses,
    bcc: draftAddresses,
    replyTo: z
      .array(draftAddress)
      .max(1, "Only one Reply-To address is supported")
      .nullish(),
    subject: z.string().nullish(),
    bodyValues: z.record(z.string(), z.object({ value: z.string() })).nullish(),
    textBody: draftBodyPart,
    htmlBody: draftBodyPart,
    inReplyTo: z.array(z.string().trim().min(1).max(998)).max(20).nullish(),
    attachments: z
      .array(draftAttachment)
      .max(
        MAX_COMPOSER_ATTACHMENT_COUNT,
        `At most ${MAX_COMPOSER_ATTACHMENT_COUNT} attachments per message`
      )
      .nullish()
      .transform((list) => list ?? [])
      .refine(
        (list) => new Set(list.map((item) => item.blobId)).size === list.length,
        "Each blob can be attached once"
      ),
  })
  .transform((input, context) => {
    const values = new Map(Object.entries(input.bodyValues ?? {}));

    const partText = (field: "textBody" | "htmlBody") => {
      const [part] = input[field] ?? [];

      if (!part) return undefined;
      const value = values.get(part.partId);

      if (!value) {
        context.addIssue({
          code: "custom",
          path: [field],
          message: "Missing bodyValues entry for the referenced part",
        });
      }

      return value?.value;
    };

    const bodyText = partText("textBody");
    const bodyHtml = partText("htmlBody");

    if (bodyText === undefined && bodyHtml === undefined) {
      context.addIssue({
        code: "custom",
        path: ["textBody"],
        message: "Give the message a textBody or htmlBody with bodyValues",
      });
    }

    return {
      from: input.from?.[0]?.email.trim().toLowerCase(),
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      replyTo: input.replyTo?.[0]?.email,
      subject: input.subject ?? "",
      bodyText: bodyText ?? "",
      bodyHtml,
      attachments: input.attachments,
      // Stored with angle brackets; JMAP gives them without.
      inReplyTo: (input.inReplyTo ?? []).map((id) =>
        id.startsWith("<") ? id : `<${id}>`
      ),
    };
  });

/** Whether an Email/set create puts the email in the drafts mailbox, to keep it. */
function inDraftsMailbox(input: Json) {
  return (
    isJsonObject(input) &&
    isJsonObject(input.mailboxIds ?? null) &&
    isJsonObject(input.mailboxIds) &&
    input.mailboxIds[DRAFTS_FOLDER_ID] === true
  );
}

type ParsedDraft = {
  message: Omit<z.output<typeof draftSchema>, "from" | "inReplyTo">;
  sourceId: string | null;
};

/** Both stored and send-now drafts use the sender the transport can actually use. */
async function parseDraft(
  state: RequestState,
  owner: JmapAccount,
  input: Json,
  senderFor: ReturnType<typeof draftSenderResolver>
) {
  const parsed = draftSchema.safeParse(input);

  if (!parsed.success) {
    return setError(invalidProperties(parsed.error.issues, { topLevel: true }));
  }

  const { from, inReplyTo, ...message } = parsed.data;

  const source = inReplyTo.length
    ? await replySource(state, owner, { messageIds: inReplyTo, emailId: null })
    : null;

  if (
    from !== undefined &&
    from !== (await senderFor(source)).address.toLowerCase()
  ) {
    return setError({
      type: "invalidProperties",
      properties: ["from"],
      description: "From must match the sending address for this message",
    });
  }

  return { message, sourceId: source?.id ?? null };
}

/**
 * Keeps a mail app's draft (Email/set create in the drafts mailbox) as one
 * of the person's drafts, which the web app lists too. Returns its id, or
 * the SetError it was not created with.
 */
async function createStoredDraft(
  state: RequestState,
  owner: JmapAccount,
  draft: ParsedDraft
) {
  const { attachments, ...message } = draft.message;

  const save = saveDraftSchema.safeParse({
    ...message,
    expectedVersion: 0,
    kind: "compose",
    // The message it answers, so sending it threads the reply.
    sourceEmailId: draft.sourceId,
    bodyHtml: message.bodyHtml ?? null,
    attachments: attachments.map((attachment) => ({
      assetId: crypto.randomUUID(),
      uploadId: attachment.uploadId,
      disposition: attachment.disposition,
      contentId: attachment.contentId,
    })),
  });

  if (!save.success) {
    return setError(
      invalidProperties(save.error.issues.map(draftIssue), {
        topLevel: true,
      })
    );
  }

  const attachmentError = await prepareDraftAttachments(
    state,
    owner,
    attachments
  );

  if (attachmentError) return setError(attachmentError);

  const id = `drf_${crypto.randomUUID()}`;

  const result = await storeDraft(
    {
      env: state.context.env,
      user: state.context.user,
      mailbox: { id: owner.id, ownerUserId: owner.ownerUserId },
    },
    id,
    save.data
  );

  if (result.status === "saved") {
    return { id, size: result.draft.bodyText.length };
  }

  if (result.status === "limit") {
    return setError({
      type: "overQuota",
      description: "Too many drafts: send or discard some first",
    });
  }

  return setError({
    type: "invalidProperties",
    properties: ["attachments"],
    description:
      result.status === "invalid" ? result.message : "Draft was not saved",
  });
}

/**
 * Why an Email/set update of a draft can't apply, or null: a draft's
 * content can't change (a mail app replaces it with a new one), and it stays
 * in the drafts mailbox with $draft until it is sent.
 */
function draftPatchError(patch: Json) {
  if (!isJsonObject(patch)) {
    const invalid: JsonObject = {
      type: "invalidPatch",
      description: "A patch is an object",
    };

    return invalid;
  }

  for (const [key, value] of Object.entries(patch)) {
    const keeps =
      (key === "keywords" &&
        isJsonObject(value) &&
        value.$draft === true &&
        value.$seen === true &&
        Object.keys(value).length === 2) ||
      (key === "keywords/$draft" && value === true) ||
      (key === "keywords/$seen" && value === true) ||
      (key === "mailboxIds" &&
        isJsonObject(value) &&
        Object.keys(value).length === 1 &&
        value[DRAFTS_FOLDER_ID] === true) ||
      (key === `mailboxIds/${DRAFTS_FOLDER_ID}` && value === true);

    if (!keeps) {
      const stays: JsonObject = {
        type: "invalidProperties",
        properties: [patchPath(key)[0] ?? key],
        description:
          "A draft stays in Drafts until it is sent; save a new draft to change it",
      };

      return stays;
    }
  }

  return null;
}

export const emailSetArguments = z.object({
  accountId,
  ifInState: z.string().nullish(),
  create: setObjects,
  update: setObjects,
  destroy: idList.nullish(),
});

type EmailSetArguments = z.output<typeof emailSetArguments>;

/** Email/set creates drafts only to send them; changing or destroying mail is organizing. */
export function emailSetScopes(args: EmailSetArguments) {
  const scopes: string[] = [];

  if (args.create && Object.keys(args.create).length) {
    scopes.push(MAIL_SEND_SCOPE);
  }

  if (
    (args.update && Object.keys(args.update).length) ||
    args.destroy?.length
  ) {
    scopes.push(MAIL_ORGANIZE_SCOPE);
  }

  return scopes;
}

export async function emailSet(
  state: RequestState,
  args: EmailSetArguments,
  submittedVersions?: ReadonlyMap<string, number>
) {
  const owner = account(state, args.accountId);
  const stub = mailboxStub(state.context.env, owner.id);
  const oldState = await stub.jmapState();

  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new MethodError("stateMismatch");
  }

  const created = new Map<string, JsonObject>();
  const notCreated = new Map<string, JsonObject>();

  const senderFor = draftSenderResolver(state.context.env, owner);
  const toSubmit: (ParsedDraft & { creationId: string })[] = [];

  for (const [creationId, input] of Object.entries(args.create ?? {})) {
    const keep = inDraftsMailbox(input);

    if (keep && !owner.canSend) {
      notCreated.set(creationId, {
        type: "forbidden",
        description: "This account cannot send",
      });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- resolve reply parents one creation at a time
    const draft = await parseDraft(state, owner, input, senderFor);

    if ("error" in draft) {
      notCreated.set(creationId, draft.error);
      continue;
    }

    if (!keep) {
      toSubmit.push({ creationId, ...draft });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- drafts are saved in the order the client gave them
    const stored = await createStoredDraft(state, owner, draft);

    if ("error" in stored) {
      notCreated.set(creationId, stored.error);
      continue;
    }

    state.createdIds.set(creationId, stored.id);
    created.set(creationId, {
      id: stored.id,
      blobId: `draft~${stored.id}`,
      threadId: stored.id,
      size: stored.size,
    });
  }

  // Without mailboxIds, clients can compose and submit in a single request.
  const drafts = toSubmit.flatMap(
    ({ creationId, message: input, sourceId }) => {
      const { attachments, ...message } = input;

      // The rules the mail app's composer follows: valid, normalized and
      // deduplicated recipients within the limits, a body, content ids.
      const compose = composeSchema.safeParse({
        ...message,
        requestId: crypto.randomUUID(),
        mailboxId: owner.id,
        attachments: attachments.map((attachment) => ({
          uploadId: attachment.uploadId,
          disposition: attachment.disposition,
          contentId: attachment.contentId,
        })),
      });

      if (!compose.success) {
        notCreated.set(
          creationId,
          invalidProperties(compose.error.issues.map(draftIssue), {
            topLevel: true,
          })
        );

        return [];
      }

      return [
        {
          creationId,
          attachments,
          draft: {
            accountId: owner.id,
            compose: compose.data,
            answers: { messageIds: [], emailId: sourceId },
          },
        },
      ];
    }
  );

  const attachmentErrors = await Promise.all(
    drafts.map(({ attachments }) =>
      prepareDraftAttachments(state, owner, attachments)
    )
  );

  for (const [index, { creationId, draft }] of drafts.entries()) {
    const error = attachmentErrors[index];

    if (error) {
      notCreated.set(creationId, error);
      continue;
    }

    // Drafts are not stored: one is sent by EmailSubmission/set in the same request.
    const id = `draft-${crypto.randomUUID()}`;
    state.drafts.set(id, draft);
    state.createdIds.set(creationId, id);
    created.set(creationId, {
      id,
      blobId: `draft~${id}`,
      threadId: id,
      size: draft.compose.bodyText.length,
    });
  }

  const updated = new Map<string, null>();
  const notUpdated = new Map<string, JsonObject>();
  const reads: [string, boolean][] = [];
  const mailboxChanges = new Map<string, MailboxChange>();

  const updates = Object.entries(args.update ?? {});

  const temporaryDraft = (id: string) =>
    state.drafts.get(id)?.accountId === owner.id;

  const isDraft = (id: string) => isStoredDraftId(id) || temporaryDraft(id);
  const draftUpdates = updates.filter(([id]) => isDraft(id));

  const deleteDraft = (id: string) =>
    temporaryDraft(id)
      ? state.drafts.delete(id)
      : stub.deleteDraft(state.context.user.id, id, submittedVersions?.get(id));

  const missingDraft = (id: string) => {
    const error: JsonObject = submittedVersions?.has(id)
      ? {
          type: "notFound",
          description: "The submitted draft version no longer exists",
        }
      : { type: "notFound" };

    return error;
  };

  const draftErrors = await Promise.all(
    draftUpdates.map(async ([id, patch]) => {
      if (
        submittedVersions?.has(id) &&
        moveDraftToSent.safeParse(patch).success
      ) {
        return (await deleteDraft(id)) ? null : missingDraft(id);
      }

      const found =
        temporaryDraft(id) || (await stub.getDraft(state.context.user.id, id));

      return found ? draftPatchError(patch) : missingDraft(id);
    })
  );

  for (const [index, [id]] of draftUpdates.entries()) {
    const error = draftErrors[index];

    if (error) notUpdated.set(id, error);
    else updated.set(id, null);
  }

  for (const [id, patch] of updates.filter(([emailId]) => !isDraft(emailId))) {
    const change = emailPatch.safeParse(patch);

    if (!change.success) {
      notUpdated.set(
        id,
        change.error.issues.some((issue) => issue.path.length === 0)
          ? { type: "invalidPatch", description: "A patch is an object" }
          : invalidProperties(change.error.issues)
      );
      continue;
    }

    const { seen, mailboxes } = change.data;

    if (seen !== undefined) reads.push([id, seen]);

    if (mailboxes) mailboxChanges.set(id, mailboxes);
    updated.set(id, null);
  }

  // Mailboxes first: an email whose move is refused isn't updated at all,
  // its $seen change included.
  const filed = mailboxChanges.size
    ? await stub.jmapChangeMailboxes(
        [...mailboxChanges].map(([emailId, change]) => ({ emailId, change })),
        {
          userId: state.context.user.id,
          // Out of Junk trusts the senders in a person's mailbox; in a
          // shared inbox only those who manage teams may, and JMAP doesn't
          // know the workspace role, so there it doesn't.
          trustSenders: owner.ownerUserId !== null,
        }
      )
    : { verdicts: [], refused: [], notFound: [] };

  // Into or out of Junk: what the person said, for the workspace too.
  await shareSpamVerdicts(state.context.env.DB, owner.id, filed.verdicts);

  for (const id of filed.notFound) {
    updated.delete(id);
    notUpdated.set(id, { type: "notFound" });
  }

  for (const id of filed.refused) {
    updated.delete(id);
    notUpdated.set(id, {
      type: "invalidProperties",
      properties: ["mailboxIds"],
      description: "The email can't be in those Mailboxes",
    });
  }

  const allowedReads = reads.filter(([id]) => !notUpdated.has(id));

  // One write and one announcement for all of them.
  const { notFound } = allowedReads.length
    ? await stub.setReadStates(
        state.context.user.id,
        allowedReads.map(([emailId, isRead]) => ({ emailId, isRead }))
      )
    : { notFound: [] };

  for (const id of notFound) {
    updated.delete(id);
    notUpdated.set(id, { type: "notFound" });
  }

  const destroyed: string[] = [];
  const notDestroyed = new Map<string, JsonObject>();
  const destroyIds = (args.destroy ?? []).filter((id) => !isDraft(id));
  const draftDestroyIds = (args.destroy ?? []).filter(isDraft);

  const draftsDeleted = await Promise.all(draftDestroyIds.map(deleteDraft));

  for (const [index, id] of draftDestroyIds.entries()) {
    if (draftsDeleted[index]) destroyed.push(id);
    else notDestroyed.set(id, missingDraft(id));
  }

  if (destroyIds.length) {
    const { emails } = await stub.jmapEmails(
      state.context.user.id,
      destroyIds,
      ["mailboxIds"]
    );

    const inTrash = emails.filter((row) => row.mailboxIds?.includes("trash"));

    // Mail is deleted for good from Trash only, as in the app. Moving it
    // there instead would answer "destroyed" for mail that still exists.
    const elsewhere = new Set(
      emails
        .filter((row) => !row.mailboxIds?.includes("trash"))
        .map((row) => row.email.id)
    );

    // Deleting for good needs send access, as in the app.
    const removed =
      inTrash.length && owner.canSend
        ? await stub.permanentlyDeleteEmails(inTrash.map((row) => row.email.id))
        : { deletedIds: [] };

    const deleted = new Set(removed.deletedIds);

    const refused = new Set(
      owner.canSend ? [] : inTrash.map((row) => row.email.id)
    );

    for (const id of destroyIds) {
      if (elsewhere.has(id)) {
        notDestroyed.set(id, {
          type: "forbidden",
          description:
            "Only mail in Trash is deleted for good; move it to Trash first",
        });
      } else if (refused.has(id)) {
        notDestroyed.set(id, {
          type: "forbidden",
          description: "Send access is required to delete mail for good",
        });
      } else if (deleted.has(id)) destroyed.push(id);
      else notDestroyed.set(id, { type: "notFound" });
    }
  }

  return {
    accountId: owner.id,
    oldState,
    newState: await stub.jmapState(),
    created: setResult(created),
    updated: setResult(updated),
    destroyed: destroyed.length ? destroyed : null,
    notCreated: setResult(notCreated),
    notUpdated: setResult(notUpdated),
    notDestroyed: setResult(notDestroyed),
  };
}
