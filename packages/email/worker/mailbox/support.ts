/** Types, constants and helpers shared by MailboxDO (index.ts) and its modules. */
import type { AiModel } from "@open-workspace/core/module";
import { eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { z } from "zod";

import type { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import type { MailboxRealtimeClientMessage } from "../../shared/mail";
import type { SenderBlock } from "../../shared/mail-feedback";
import { headerValues } from "../../shared/mail-headers";
import type { ImportPlacement } from "../../shared/mail-import";
import { rawHeaderText } from "../mail/inbound";
import { customFolderPredicate, systemFolderPredicate } from "./folder-model";
import type { MailboxState, SystemFolderType } from "./folder-model";
import type { MailboxDO } from "./index";
import type { searchDrafts } from "./mailbox-drafts";
import type { SpamVerdict } from "./placement";
import {
  conversations,
  emailReadStates,
  emails,
  folders,
  mailboxAiConfiguration,
  mailRules,
  pendingInbound,
  pendingObjectDeletions,
  senders,
  unsubscriptions,
} from "./schema";
import type {
  AutoReplySettings,
  Draft,
  Email,
  FolderRecord,
  MailRule,
  PendingInbound,
} from "./schema";

export const schema = {
  conversations,
  emailReadStates,
  emails,
  folders,
  mailboxAiConfiguration,
  mailRules,
  pendingInbound,
  pendingObjectDeletions,
  senders,
  unsubscriptions,
};

export type MailboxDatabase = DrizzleSqliteDODatabase<typeof schema>;

/** The change counter whose inbox counts D1 has (see `syncInboxCounts`). */
export const COUNTS_VERSION_KEY = "inboxCountsVersion";

/** The version web clients were last told (see `announce`). */
export const WEB_VERSION_KEY = "webVersion";
export const INBOUND_ALARM_BATCH_SIZE = 1;
export const OBJECT_DELETION_ALARM_BATCH_SIZE = 100;
export const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

/** A raw copy not yet in the mail archive waits for the hourly archive retry. */
export const ARCHIVE_WAIT_MS = 60 * 60 * 1000;
export const MAX_INBOUND_RETRY_AGE_MS = 24 * 60 * 60 * 1000;

/** Attempts a delivery may end without an outcome (alarm killed) before it is stored unparsed. */
export const MAX_UNFINISHED_INBOUND_ATTEMPTS = 3;

export const ALARM_WAKE_DELAY_MS = 1000;

export const DAY_MS = 24 * 60 * 60 * 1000;

export type AutoReplyInput = Omit<
  AutoReplySettings,
  "id" | "updatedBy" | "updatedAt" | "enabled"
> & { enabled?: boolean };

/** Bounds one emptying or retention pass, so a huge Trash can't hold the object. */
export const RETENTION_BATCH_SIZE = 100;

export const PRESENCE_TTL_MS = 60_000;
export const AI_CONFIGURATION_ID = "default";

/** Per person and mailbox; a runaway client can't fill the mailbox's storage. */
export const MAX_DRAFTS_PER_USER = 200;

/** Set while imported mail has not been announced (counts, realtime, JMAP state). */
export const IMPORT_PENDING_KEY = "import:pending";

/**
 * Custom folders imports created, until a restored settings line or the
 * person orders them.
 */
export const IMPORTED_FOLDERS_KEY = "imported-folders";

/** How long imported mail may wait to be announced when the importer does not finish. */
export const IMPORT_ANNOUNCE_DELAY_MS = 15_000;

/** Browser sessions, authorized against their session on every update. */
export const SESSION_SOCKET_TAG = "session";

/** JMAP EventSource streams held by the Worker; they receive the new state. */
export const JMAP_SOCKET_TAG = "jmap";

/** What a browser session sends: whether its tab is visible. */
export const visibilitySchema = z.enum([
  "visible",
  "hidden",
]) satisfies z.ZodType<MailboxRealtimeClientMessage>;

/** Who a session socket belongs to; it survives hibernation with the socket. */
export const socketAttachmentSchema = z.object({
  userId: z.string(),
  sessionId: z.string(),
  sessionTokenHash: z.string(),
  visibility: visibilitySchema,
  presenceUpdatedAt: z.number(),
});

export type MailboxSocketAttachment = z.output<typeof socketAttachmentSchema>;

/** A session socket's attachment; null for other sockets (JMAP streams carry none). */
export function socketAttachment(socket: WebSocket) {
  const attachment = socketAttachmentSchema.safeParse(
    socket.deserializeAttachment()
  );

  return attachment.success ? attachment.data : null;
}

export function errorMessage(cause: unknown) {
  return cause instanceof Error ? cause.message : String(cause);
}

export function retryDelay(attempts: number) {
  return Math.min(
    MAX_RETRY_DELAY_MS,
    5000 * 2 ** Math.min(Math.max(attempts - 1, 0), 10)
  );
}

/** Whether a delivery has been retried for as long as it may be. */
export function isPastRetryAge(job: PendingInbound, now: number) {
  return now - job.receivedAt.getTime() >= MAX_INBOUND_RETRY_AGE_MS;
}

export function stringListJson(values: string[]) {
  return JSON.stringify([...new Set(values)]);
}

/** Only an explicit JMAP follow-up removes a submitted JMAP draft. */
export type SendingDraft = { id: string; version: number; keep?: boolean };

export type DraftInput = Omit<Draft, "userId" | "version" | "updatedAt">;

export type MailboxBackupSettings = ReturnType<MailboxDO["backupSettings"]>;

export type SaveDraftResult =
  | { status: "saved"; draft: Draft }
  | { status: "conflict"; draft: Draft | null }
  | { status: "limit" };

export type ConversationUpdate = {
  mailboxState?: MailboxState;
  folderId?: string | null;
};

export type ConversationCursorPosition = {
  timelineAt: number;
  emailId: string;
};

export const listEmailColumns = {
  id: emails.id,
  conversationId: emails.conversationId,
  direction: emails.direction,
  fromJson: emails.fromJson,
  replyToJson: emails.replyToJson,
  toJson: emails.toJson,
  ccJson: emails.ccJson,
  bccJson: emails.bccJson,
  subject: emails.subject,
  preview: emails.preview,
  transportState: emails.transportState,
  transportError: emails.transportError,
  deliveryStatusJson: emails.deliveryStatusJson,
  timelineAt: emails.timelineAt,
  senderIntelJson: emails.senderIntelJson,
};

export type ListEmail = Pick<Email, keyof typeof listEmailColumns>;

export type ConversationListItem = {
  email: ListEmail;
  searchMatch: { id: string; snippet: string; quoted: boolean } | null;
  messageCount: number;
  unreadCount: number;
  hasIncoming: boolean;
  hasOutgoing: boolean;
  mailboxState: MailboxState;
  folderId: string | null;
  /** The person has a reply draft in this conversation. */
  hasDraft: boolean;
  /**
   * The names the conversation's senders gave, by lowercase address: your
   * own reply names them by address only.
   */
  senderNames: Record<string, string>;
};

/** A page of a folder's list: conversations, or in Drafts the person's drafts. */
export type ConversationPage = {
  items: ConversationListItem[];
  drafts: ReturnType<typeof searchDrafts>["drafts"];
  next: ConversationCursorPosition | null;
  version: number;
};

export type SubmitOutgoingResult = {
  outcome: "inserted" | "existing" | "conflict";
  email: Email;
  /** A reply from Spam says its senders are not spam, as Not spam does. */
  verdicts?: SpamVerdict[];
};

export type InboundDeliveryInput = {
  id: string;
  mailboxId: string;
  rawObjectKey: string;
  envelopeFrom: string;
  envelopeTo: string;
  /** Set when this is a member's copy of mail to a workspace mailing list. */
  listAddress?: string;
  receivedAt: number;
};

/** Original mailbox identifiers and delivery metadata kept in a snapshot. */
export type ImportOriginal = Pick<
  Email,
  | "envelopeTo"
  | "listId"
  | "listPostAddress"
  | "transportState"
  | "transportError"
  | "deliveryStatusJson"
> & { emailId: string; conversationId: string };

export type ImportMessageInput = {
  linkedFiles?: import("./model").StoredAttachment[];
  /** The import's delivery id: the message is stored as `inboundMessageId(importId)`. */
  importId: string;
  /** Where the route stored the raw message. */
  rawObjectKey: string;
  /** The mailbox's own address, which tells sent mail from received. */
  mailboxAddress: string;
  /** Configured aliases when the source leaves direction unspecified. */
  aliases: string[];
  /** When the message was received; the Date header (then now) without one. */
  receivedAt: number | null;
  placement: ImportPlacement;
  /** A custom folder (by name, created when missing) for a message in the Inbox. */
  folderName: string | null;
  /** The people a received message is read for. */
  seenBy: string[];
  /** The conversation the importer's thread key names; null threads by Message-ID headers. */
  conversationId: string | null;
  /**
   * The ids the message and its conversation had in this mailbox (a
   * backup's): the message still here is a duplicate, and its conversation
   * still here takes it instead of `conversationId`.
   */
  original: ImportOriginal | null;
  /** Null decides by the From address. */
  direction: "incoming" | "outgoing" | null;
};

export type ImportMessageResult =
  | {
      status: "imported";
      id: string;
      conversationId: string;
      /** Why the requested folder was not used, if it was not. */
      folderSkipped: "limit" | "invalid" | null;
    }
  | { status: "duplicate"; id: string; conversationId: string }
  | { status: "unprocessable"; reason: string };

/** The Date header of a raw message, in ms, if it parses. */
export function headerDate(rawMime: ArrayBuffer) {
  const value = headerValues(rawHeaderText(rawMime), "date")[0];
  const time = value ? Date.parse(value) : Number.NaN;

  return Number.isFinite(time) ? time : null;
}

export type FolderListItem = {
  id: string;
  name: string;
  kind: "system" | "custom";
  systemType: SystemFolderType | typeof DRAFTS_FOLDER_ID | null;
  sortOrder: number;
  totalCount: number;
  unreadCount: number;
};

export type MailFolder =
  | (FolderRecord & { kind: "custom"; systemType: null })
  | {
      id: string;
      name: string;
      kind: "system";
      systemType: SystemFolderType;
      sortOrder: number;
    };

export type FolderListRow = {
  id: string;
  name: string;
  kind: "system" | "custom";
  system_type: SystemFolderType | null;
  sort_order: number;
  total_count: number;
  unread_count: number;
};

export type FolderCounts = {
  totalCount: number;
  unreadCount: number;
};

export function folderMembership(folder: MailFolder) {
  return folder.kind === "custom"
    ? sql`${eq(conversations.folderId, folder.id)} and ${sql.raw(customFolderPredicate("conversations"))}`
    : sql.raw(systemFolderPredicate(folder.systemType, "conversations"));
}

export type TransportUpdate = {
  state: Email["transportState"];
  messageIdHeader?: string;
  error?: string | null;
};

export const MAX_RULES = 100;
export const RULE_TEST_SCAN = 500;

export function ruleView(rule: MailRule) {
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    match: rule.match,
    conditions: rule.conditionsJson,
    actions: rule.actionsJson,
    stopProcessing: rule.stopProcessing,
    updatedAt: rule.updatedAt.getTime(),
  };
}

export type InboundScreening = {
  block: SenderBlock | null;
  trusted: boolean;
};

export const LIKE_ESCAPE = (value: string) =>
  value.replaceAll(/[\\%_]/gu, (char) => `\\${char}`);

/** SQL predicate on a lowercased address expression for a block pattern. */
export function blockPatternPredicate(expression: SQL, pattern: string) {
  if (!pattern.startsWith("@")) return eq(expression, pattern);
  const domain = LIKE_ESCAPE(pattern.slice(1));

  return sql`(${expression} like ${`%@${domain}`} escape '\\' or ${expression} like ${`%.${domain}`} escape '\\')`;
}

/**
 * What the mailbox's modules work with: its database and storage, its
 * bindings, and the Durable Object's own steps they trigger.
 */
export type MailboxContext = {
  db: MailboxDatabase;
  state: DurableObjectState;
  env: Env;
  /**
   * The one way a change is announced. It always moves the JMAP state and
   * tells JMAP streams; `web` (default) also moves the version web
   * clients compare their data with, writes the inbox counts to D1 and
   * tells open apps; `push` (default) also tells push subscribers.
   * `delivered` says new mail arrived, which JMAP clients hear of as an
   * EmailDelivery change. Settles once D1 has the counts (at once
   * without `web`).
   */
  announce: (options?: {
    web?: boolean;
    push?: boolean;
    delivered?: boolean;
    /** False when only the D1 version needs advancing. */
    inboxChanged?: boolean;
  }) => Promise<void>;
  scheduleAlarm: (at: number) => Promise<void>;
  scheduleRetention: () => void;
  getEmail: (id: string) => Email | null;
  resolveParent: (inReplyTo: string[], references: string[]) => Email | null;
  /** Participant suggestions are read again after a change. */
  forgetParticipants: () => void;
  getEmailByMessageId: (messageIdHeader: string) => Email | null;
  /** The AI model that classifies incoming mail; tests replace it. */
  classificationModel: () => Promise<AiModel | null>;
  /** When an unfinished delivery is tried again; the alarm keeps it. */
  noteAttemptAlarm: (at: number) => void;
  /** The change counter web clients compare their data with: moved only by an announcement they hear. */
  version: () => number;
  /** Messages being handed to Email Sending now; one send each at a time. */
  sending: Set<string>;
};
