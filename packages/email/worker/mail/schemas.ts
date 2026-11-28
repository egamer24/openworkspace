import { emailSchema } from "@open-workspace/core/module";
import { z } from "zod";

import { MOVABLE_SYSTEM_FOLDER_IDS } from "../../shared/folder-order";
import {
  mailboxStates,
  MAX_BULK_CONVERSATION_COUNT,
  MAX_COMPOSER_ATTACHMENT_BYTES,
  MAX_COMPOSER_ATTACHMENT_COUNT,
  MAX_COMPOSER_HTML_LENGTH,
  MAX_COMPOSER_TEXT_LENGTH,
  MAX_CUSTOM_FOLDER_COUNT,
  MAX_MAIL_RECIPIENTS,
  replyActionModes,
  autoReplyAudiences,
} from "../../shared/mail";
import {
  MAX_TRANSLATION_CHARACTERS,
  MAX_TRANSLATION_SEGMENTS,
} from "../../shared/mail-translation";
import { dedupeRecipientFields, recipientCount } from "./recipients";

export const folderSchema = z.string().trim().min(1).max(80);

const customFolderNameSchema = z.string().trim().min(1).max(80);

export const createFolderSchema = z.object({
  name: customFolderNameSchema,
});

export const renameFolderSchema = createFolderSchema;

export const mailboxAiConfigurationSchema = z.object({
  instructions: z.string().trim().max(4000),
  confidenceThreshold: z.number().int().min(50).max(100),
});

export const retentionFolderSchema = z.enum(["trash", "spam"]);

/** Every folder but Inbox, in order: the movable system folders and the custom ones. */
export const reorderFoldersSchema = z.object({
  folderIds: z
    .array(folderSchema)
    .max(MAX_CUSTOM_FOLDER_COUNT + MOVABLE_SYSTEM_FOLDER_IDS.length)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "Folder order contains duplicate ids",
    }),
});

export const mailboxQuerySchema = z.object({
  mailboxId: z.string().min(1),
});

export const recipientSuggestionQuerySchema = z.object({
  q: z.string().trim().max(200).default(""),
  limit: z.coerce.number().int().min(1).max(12).default(8),
});

export const remoteProxyQuerySchema = mailboxQuerySchema.extend({
  /** From the conversation response (`remoteTokens`, for this `url`); see remote-token.ts. */
  token: z.string().min(1).max(512),
  url: z.string().trim().min(1).max(4096),
});

export const conversationListQuerySchema = mailboxQuerySchema.extend({
  folder: folderSchema.default("inbox"),
  limit: z.coerce.number().int().min(1).max(50).default(25),
  cursor: z.string().trim().min(1).max(512).optional(),
  search: z.string().trim().max(200).optional(),
  unreadOnly: z.literal("true").optional(),
});

export const conversationMessagesQuerySchema = mailboxQuerySchema.extend({
  match: z.string().min(1).max(512).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(25),
  cursor: z.string().trim().min(1).max(512).optional(),
});

export const mailboxStateSchema = z.enum(mailboxStates);

export const messageReadSchema = z.object({
  isRead: z.boolean(),
});

export const messageTranslationSchema = z.object({
  language: z
    .string()
    .trim()
    .min(2)
    .max(35)
    .regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/u),
  segments: z
    .array(z.string().trim().min(1).max(MAX_TRANSLATION_CHARACTERS))
    .min(1)
    .max(MAX_TRANSLATION_SEGMENTS),
});

export const createUploadSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.string().trim().min(1).max(255),
  size: z.number().int().positive().max(MAX_COMPOSER_ATTACHMENT_BYTES),
});

export const uploadIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^upl_[a-f0-9]{32}$/u, "Attachment upload id is invalid");

const contentIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/u, "Content ID is invalid");

export const outboundAttachmentSchema = z
  .object({
    uploadId: uploadIdSchema,
    disposition: z.enum(["attachment", "inline"]).default("attachment"),
    contentId: contentIdSchema.optional(),
  })
  .superRefine((attachment, context) => {
    if (attachment.disposition === "inline" && !attachment.contentId) {
      context.addIssue({
        code: "custom",
        path: ["contentId"],
        message: "Inline attachments require a content ID",
      });
    }

    if (attachment.disposition === "attachment" && attachment.contentId) {
      context.addIssue({
        code: "custom",
        path: ["contentId"],
        message: "Regular attachments cannot have a content ID",
      });
    }
  });

/** Saved rich content from the composer's editor (rich-content.ts). */
export const richContentFields = {
  /** Stored as given; no text and no image deletes the content. */
  html: z.string().max(20_000),
  text: z.string().max(10_000),
  /**
   * Its `cid:` images: a new composer upload (`uploadId`), or one it already
   * had, kept under its content id.
   */
  images: z
    .array(
      z.object({
        contentId: contentIdSchema,
        uploadId: uploadIdSchema.optional(),
      })
    )
    .max(10)
    .default([]),
  /** The mailbox new images were uploaded through (uploads are per mailbox). */
  uploadMailboxId: z.string().min(1).max(80).optional(),
};

export const signatureSchema = z.object({
  ...richContentFields,
  useOnNew: z.boolean().default(true),
  useOnReply: z.boolean().default(true),
});

/** Saved images (a signature's) a body shows by `cid:`, by owner and content id. */
export const storedImageRefSchema = z.object({
  ownerId: z.string().min(1).max(80),
  contentId: contentIdSchema,
});

const storedImagesSchema = z
  .array(storedImageRefSchema)
  .max(MAX_COMPOSER_ATTACHMENT_COUNT)
  .default([]);

const timestamp = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value));

/** One of an auto-reply's two messages; kept when switched off. */
const autoReplyMessageFields = {
  enabled: z.boolean(),
  subject: z
    .string()
    .trim()
    .max(998)
    .nullable()
    .default(null)
    .transform((value) => value || null),
  ...richContentFields,
};

export const autoReplyFields = {
  enabled: z.boolean().optional(),
  startsAt: timestamp.nullable().default(null),
  endsAt: timestamp.nullable().default(null),
  replyIntervalDays: z.number().int().min(1).max(30).default(4),
  /** For senders in the workspace's mail domains. */
  inside: z.object(autoReplyMessageFields),
  /** For everyone else, or only people the mailbox has written to. */
  outside: z.object({
    ...autoReplyMessageFields,
    audience: z.enum(autoReplyAudiences).default("everyone"),
  }),
};

export const autoReplySchema = z
  .object(autoReplyFields)
  .superRefine((value, context) => {
    if (value.startsAt && value.endsAt && value.endsAt <= value.startsAt) {
      context.addIssue({
        code: "custom",
        path: ["endsAt"],
        message: "The end must be after the start",
      });
    }
  });

export const outboundMessageContentFields = {
  bodyText: z.string().max(500_000).default(""),
  /**
   * Appends the signature that applies: the team address's, or the sender's
   * own for their own mailbox. For API and MCP callers; the web app puts the
   * signature in its editor instead.
   */
  includeSignature: z.boolean().optional(),
  /**
   * Saved images (a signature's) the body shows by `cid:`, sent inline
   * without uploading them again.
   */
  storedImages: storedImagesSchema,
  bodyHtml: z.string().max(1_000_000).optional(),
  attachments: z
    .array(outboundAttachmentSchema)
    .max(MAX_COMPOSER_ATTACHMENT_COUNT)
    .default([])
    .refine(
      (attachments) =>
        new Set(attachments.map((file) => file.uploadId)).size ===
        attachments.length,
      { message: "Duplicate attachment uploads are not allowed" }
    )
    .refine(
      (attachments) => {
        const contentIds = attachments.flatMap((file) =>
          file.contentId ? [file.contentId.toLocaleLowerCase("en-US")] : []
        );

        return new Set(contentIds).size === contentIds.length;
      },
      { message: "Duplicate attachment content IDs are not allowed" }
    ),
};

const hasMessageContent = (value: {
  bodyText: string;
  bodyHtml?: string;
  attachments: readonly unknown[];
}) =>
  Boolean(
    value.bodyText.trim() || value.bodyHtml?.trim() || value.attachments.length
  );

const missingMessageBody = {
  path: ["bodyText"],
  message: "Add text or a file to the message before sending",
};

export const outboundContentFields = {
  mailboxId: z.string().min(1),
  ...outboundMessageContentFields,
};

export const draftIdSchema = z
  .string()
  .regex(/^drf_[A-Za-z0-9-]{8,64}$/u, "Draft id is invalid");

const outboundRequestFields = {
  requestId: z.uuid(),
  /** The sender's draft of this message, deleted once it is accepted. */
  draftId: draftIdSchema.optional(),
  draftVersion: z.number().int().positive().optional(),
  ...outboundContentFields,
};

export const outboundRecipientFields = {
  to: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).default([]),
  cc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).default([]),
  bcc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).default([]),
};

export const composeSchema = z
  .object({
    ...outboundRequestFields,
    ...outboundRecipientFields,
    replyTo: emailSchema.optional(),
    subject: z.string().trim().max(998).default(""),
  })
  .transform((value) => ({
    ...value,
    ...dedupeRecipientFields(value),
  }))
  .refine(hasMessageContent, missingMessageBody)
  .refine((value) => recipientCount(value) > 0, {
    message: "Add at least one recipient in To, Cc, or Bcc",
  })
  .refine((value) => recipientCount(value) <= MAX_MAIL_RECIPIENTS, {
    message: `An email can have at most ${MAX_MAIL_RECIPIENTS} recipients across To, Cc, and Bcc`,
  });

export const replySchema = z
  .object({
    ...outboundRequestFields,
    mode: z.enum(replyActionModes),
    cc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).optional(),
    bcc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).optional(),
  })
  .refine(hasMessageContent, missingMessageBody);

export const forwardedAttachmentIdsSchema = z.array(z.string().min(1).max(255));

export const forwardSchema = z
  .object({
    forwardedAttachmentIds: forwardedAttachmentIdsSchema.optional(),
    ...outboundRequestFields,
    ...outboundRecipientFields,
    replyTo: emailSchema.optional(),
  })
  .transform((value) => ({
    ...value,
    ...dedupeRecipientFields(value),
  }))
  .refine((value) => recipientCount(value) > 0, {
    message: "Add at least one recipient in To, Cc, or Bcc",
  })
  .refine((value) => recipientCount(value) <= MAX_MAIL_RECIPIENTS, {
    message: `An email can have at most ${MAX_MAIL_RECIPIENTS} recipients across To, Cc, and Bcc`,
  });

export const attachmentPreflightSchema = z.discriminatedUnion("kind", [
  z.object({
    ...outboundContentFields,
    kind: z.literal("compose"),
    subject: z.string().trim().max(998).default(""),
  }),
  z.object({
    ...outboundContentFields,
    kind: z.literal("forward"),
    forwardedAttachmentIds: forwardedAttachmentIdsSchema.optional(),
    sourceEmailId: z.string().trim().min(1).max(255),
  }),
  z.object({
    ...outboundContentFields,
    kind: z.literal("reply"),
    sourceEmailId: z.string().trim().min(1).max(255),
    mode: z.enum(replyActionModes),
    cc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).optional(),
    bcc: z.array(emailSchema).max(MAX_MAIL_RECIPIENTS).optional(),
  }),
]);

export const updateConversationSchema = z
  .object({
    mailboxState: mailboxStateSchema.optional(),
    folderId: z.string().min(1).nullable().optional(),
  })
  .refine(
    (value) => value.mailboxState !== undefined || value.folderId !== undefined,
    {
      message: "No changes supplied",
    }
  );

const bulkConversationIdsSchema = z
  .array(z.string().trim().min(1).max(255))
  .min(1)
  .max(MAX_BULK_CONVERSATION_COUNT)
  .transform((ids) => [...new Set(ids)]);

export const bulkConversationActionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("read"),
    conversationIds: bulkConversationIdsSchema,
    isRead: z.boolean(),
  }),
  z
    .object({
      type: z.literal("update"),
      conversationIds: bulkConversationIdsSchema,
      sourceFolderId: z.string().trim().min(1).max(255),
      update: updateConversationSchema,
      /**
       * Puts conversations back as an Undo: into or out of Spam it is no
       * verdict on their senders, and trusts none of them.
       */
      undo: z.boolean().default(false),
      offerUndo: z.boolean().optional(),
    })
    .refine(
      ({ undo, update }) =>
        undo ||
        !update.folderId ||
        !update.mailboxState ||
        update.mailboxState === "active",
      {
        path: ["update", "mailboxState"],
        message: "Moving to a custom folder requires the active mailbox state",
      }
    ),
  z.object({
    type: z.literal("delete_permanently"),
    conversationIds: bulkConversationIdsSchema,
  }),
]);

export const blockSenderSchema = z.object({
  pattern: z.string().trim().min(3).max(320),
  moveExisting: z.boolean().default(false),
});

export const blockPatternQuerySchema = z.object({
  pattern: z.string().trim().min(3).max(320),
});

export const trustSenderSchema = z.object({
  address: emailSchema,
  trusted: z.boolean(),
});

export const unsubscribeSchema = z.object({
  /** "link" records that the person opened the sender's page themselves. */
  method: z.enum(["auto", "link"]).default("auto"),
});

export const bulkReportSchema = z.object({
  conversationIds: z.array(z.string().trim().min(1).max(255)).min(1).max(100),
});

/** Addresses as typed: a draft may hold ones that aren't valid yet. */
const draftAddressesSchema = z
  .array(z.string().trim().min(1).max(320))
  .max(MAX_MAIL_RECIPIENTS)
  .default([]);

const draftReferenceSchema = z
  .string()
  .min(1)
  .max(200)
  .nullable()
  .default(null);

/** A composer file a draft keeps, named by its upload; the server adds the rest. */
const draftAttachmentsSchema = z
  .array(z.object({ assetId: z.uuid() }).and(outboundAttachmentSchema))
  .max(MAX_COMPOSER_ATTACHMENT_COUNT)
  .default([])
  .refine(
    (attachments) =>
      new Set(attachments.map((file) => file.uploadId)).size ===
      attachments.length,
    { message: "Duplicate attachment uploads are not allowed" }
  );

// A draft row stays well under the Durable Object's 2 MB value limit even
// when every character takes three UTF-8 bytes.
export const saveDraftSchema = z
  .object({
    /** The version this save is based on; 0 creates the draft. */
    expectedVersion: z.number().int().nonnegative(),
    kind: z.enum(["compose", "reply", "forward"]),
    sourceEmailId: draftReferenceSchema,
    forwardedAttachmentIds: forwardedAttachmentIdsSchema
      .nullable()
      .default(null),
    conversationId: draftReferenceSchema,
    replyMode: z.enum(replyActionModes).nullable().default(null),
    to: draftAddressesSchema,
    cc: draftAddressesSchema,
    bcc: draftAddressesSchema,
    replyTo: z.string().trim().max(320).nullable().default(null),
    subject: z.string().max(998).default(""),
    bodyText: z.string().max(MAX_COMPOSER_TEXT_LENGTH).default(""),
    bodyHtml: z.string().max(MAX_COMPOSER_HTML_LENGTH).nullable().default(null),
    editorHtml: z
      .string()
      .max(MAX_COMPOSER_HTML_LENGTH)
      .nullable()
      .default(null),
    attachments: draftAttachmentsSchema,
    /** Signature images the HTML shows; the draft keeps its own copies. */
    storedImages: storedImagesSchema,
  })
  .refine((value) => value.kind === "compose" || value.sourceEmailId, {
    path: ["sourceEmailId"],
    message: "Replies and forwards name their message",
  })
  .refine((value) => value.kind !== "reply" || value.conversationId, {
    path: ["conversationId"],
    message: "Replies name their conversation",
  })
  .refine((value) => value.kind !== "reply" || value.replyMode, {
    path: ["replyMode"],
    message: "Replies name their reply mode",
  });
