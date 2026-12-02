import { toolOutput, withId } from "@open-workspace/core/module";
import { z } from "zod";

/**
 * The mail tools' `outputSchema`s: the fields of each answer a client may
 * rely on. Answers may carry more.
 */

/** What a change answers with: only that it was made. */
export const done = toolOutput({});

const someObjects = z.array(z.looseObject({}));

export const mailboxListOutput = toolOutput({
  mailboxes: z.array(
    withId({
      address: z.string(),
      displayName: z.string(),
      kind: z.enum(["personal", "shared"]),
      canSend: z.boolean(),
      canOrganize: z.boolean(),
      unreadCount: z.number(),
    })
  ),
});

export const folderListOutput = toolOutput({
  folders: z.array(
    withId({
      name: z.string(),
      totalCount: z.number(),
      unreadCount: z.number(),
    })
  ),
});

export const conversationListOutput = toolOutput({
  conversations: z.array(
    withId({
      conversationId: z.string(),
      subject: z.string(),
      messageCount: z.number(),
      unreadCount: z.number(),
      isUnread: z.boolean(),
    })
  ),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass as cursor for the next page; null on the last"),
});

export const conversationOutput = toolOutput({
  messages: z.array(withId({})),
  messageCount: z.number(),
  unreadCount: z.number(),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass as cursor for older messages; null when there are none"),
});

export const suggestionsOutput = toolOutput({ suggestions: someObjects });

export const authenticationOutput = toolOutput({
  original: z.looseObject({ subject: z.string() }),
});

export const sentOutput = toolOutput({
  messageId: z.string(),
  conversationId: z.string(),
  transportState: z.string(),
  transportError: z.string().nullable(),
});

export const sentAgainOutput = toolOutput({
  messageId: z.string(),
  transportState: z.string(),
  transportError: z.string().nullable(),
});

export const uploadOutput = toolOutput({ upload: withId({}) });

export const readOutput = toolOutput({
  previousVersion: z.number(),
  version: z.number(),
});

export const bulkOutput = toolOutput({
  updatedCount: z.number(),
  places: someObjects,
});

export const emptiedOutput = toolOutput({
  deleted: z.number(),
  remaining: z.number(),
});

export const folderOutput = toolOutput({
  folder: withId({ name: z.string() }),
});

export const aiSettingsOutput = toolOutput({ settings: z.looseObject({}) });

export const autoReplyOutput = toolOutput({
  status: z.enum(["off", "scheduled", "active", "ended"]),
  settings: z.looseObject({ enabled: z.boolean() }).nullable(),
});

export const rulesOutput = toolOutput({
  canEdit: z.boolean().describe("Whether you may change them"),
  rules: z.array(withId({ name: z.string() })),
});

export const ruleOutput = toolOutput({ rule: withId({ name: z.string() }) });

export const ruleTestOutput = toolOutput({});

export const unsubscribeOutput = toolOutput({
  outcome: z.enum(["opened", "done", "requested", "link", "failed"]),
});

export const placesOutput = toolOutput({ places: someObjects });

export const blockedSendersOutput = toolOutput({ blocked: someObjects });

export const workspaceBlockedSendersOutput = toolOutput({
  blockedSenders: z.array(z.looseObject({ pattern: z.string() })),
});

export const workspaceBlockOutput = toolOutput({ pattern: z.string() });

export const securityOutput = z.looseObject({
  messageId: z.string(),
  subject: z.string(),
  verdict: z.string(),
  warnings: z.array(z.unknown()),
  unsubscribe: z.object({
    available: z.boolean(),
    oneClick: z.boolean(),
    byEmail: z.boolean(),
    pageUrl: z.string().nullable(),
  }),
});
