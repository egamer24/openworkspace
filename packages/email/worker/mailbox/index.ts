import { aiModel, inJsonList } from "@open-workspace/core/module";
import { DurableObject } from "cloudflare:workers";
import { and, desc, eq, isNotNull, or, min, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";

import migrations from "../../drizzle/mailbox/migrations.js";
import { conversationFolder } from "../../shared/folder-order";
import { mailboxRealtimeUpdate } from "../../shared/mail";
import type { MailboxPushJob } from "../../shared/mail";
import { blockPatternsFor } from "../../shared/mail-feedback";
import type { Unsubscription } from "../../shared/mail-feedback";
import type { JmapStateMessage } from "../jmap/push-types";
import type { DraftSenders } from "../mail/draft-sender";
import { listActiveMailboxSessions } from "../mail/mailbox-directory";
import { hasNewRecipients } from "../mail/outbound-threading";
import { suggestParticipants } from "../mail/participants";
import type { ParticipantSource } from "../mail/participants";
import type { RecipientFields } from "../mail/recipients";
import type { RuleInput } from "../mail/rules";
import { officePreviewKey } from "../mail/storage-keys";
import { storeEmail } from "./email-index";
import type { MailboxState } from "./folder-model";
import {
  advanceInboxCountsVersion,
  readInboxCounts,
  writeInboxCounts,
} from "./inbox-counts";
import type { InboxCounts } from "./inbox-counts";
import { bumpJmapState, currentSeq, jmapState } from "./jmap-change-log";
import type { jmapChanges as jmapChangeLog } from "./jmap-change-log";
import { jmapEmails } from "./jmap-email-rows";
import type { MailboxChange } from "./jmap-placement";
import type { queryEmails as queryJmapEmails } from "./jmap-store";
import * as autoReplies from "./mailbox-auto-reply";
import * as mailboxBackup from "./mailbox-backup";
import * as mailboxDrafts from "./mailbox-drafts";
import * as mailboxFolders from "./mailbox-folders";
import * as mailboxImport from "./mailbox-import";
import * as mailboxInbound from "./mailbox-inbound";
import * as mailboxJmap from "./mailbox-jmap";
import * as mailboxOutbound from "./mailbox-outbound";
import * as mailboxRules from "./mailbox-rules";
import * as senderSafety from "./mailbox-senders";
import * as mailboxStorage from "./mailbox-storage";
import * as mailboxViews from "./mailbox-views";
import type {
  MailboxAiConfiguration,
  RecipientDeliveryStatus,
  SenderIntel,
} from "./model";
import {
  dispatchOfficePreviewJobs,
  hasPendingOfficePreviews,
  nextOfficePreviewAttempt,
  prepareOfficePreviews,
} from "./office-preview-jobs";
import {
  blocksForLeavingSpam,
  fileConversations,
  placeConversations,
} from "./placement";
import type { RetentionFolder } from "./retention";
import {
  conversations,
  drafts,
  emailReadStates,
  pendingInbound,
  pendingObjectDeletions,
  emails,
  folders,
  systemFolderOrder,
  senderFeedback,
  senders,
  spamUndoReceipts,
  unsubscriptions,
} from "./schema";
import type { NewEmail, NewFolder } from "./schema";
import { setSenderBlocked } from "./senders";
import {
  withSpamUndo,
  undoSpam,
  nextSpamUndoExpiry,
  expireSpamUndo,
} from "./spam-undo";
import type {
  AutoReplyInput,
  ConversationCursorPosition,
  ConversationPage,
  ConversationUpdate,
  DraftInput,
  ImportMessageInput,
  ImportOriginal,
  InboundDeliveryInput,
  MailboxBackupSettings,
  MailboxDatabase,
  MailboxSocketAttachment,
  SendingDraft,
  TransportUpdate,
  MailboxContext,
} from "./support";
import {
  ALARM_WAKE_DELAY_MS,
  COUNTS_VERSION_KEY,
  WEB_VERSION_KEY,
  IMPORT_PENDING_KEY,
  JMAP_SOCKET_TAG,
  PRESENCE_TTL_MS,
  SESSION_SOCKET_TAG,
  folderMembership,
  schema,
  socketAttachment,
  visibilitySchema,
} from "./support";

export class MailboxDO extends DurableObject<Env> {
  private readonly db: MailboxDatabase;
  private readonly state: DurableObjectState;
  private readonly context: MailboxContext;
  /** Messages being handed to Email Sending now; one send each at a time. */
  private readonly sending = new Set<string>();
  private recentParticipantSources: ParticipantSource[] | null = null;
  /** The running D1 write of the inbox counts; see `syncInboxCounts`. */
  private countsWrite: Promise<void> | null = null;
  private pendingCounts: "recount" | "version" | null = null;
  /** What the last successful write stored, so the next writes only what changed. */
  private writtenCounts: InboxCounts | null = null;
  /** The D1 bookmark after that write; realtime messages pass it on. */
  private countsBookmark: string | null = null;
  /**
   * The wake this alarm set before parsing a delivery, for when it is killed
   * mid-parse; replaced by the real next wake once the attempt finishes.
   */
  private attemptAlarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.state = ctx;
    this.db = drizzle(ctx.storage, { schema });

    this.context = {
      db: this.db,
      state: ctx,
      env,
      announce: (options) => this.announce(options),
      scheduleAlarm: (at) => this.scheduleAlarm(at),
      scheduleRetention: () => this.scheduleRetention(),
      getEmail: (id) => this.getEmail(id),
      resolveParent: (inReplyTo, references) =>
        this.resolveParent(inReplyTo, references),
      forgetParticipants: () => {
        this.recentParticipantSources = null;
      },
      getEmailByMessageId: (messageIdHeader) =>
        this.getEmailByMessageId(messageIdHeader),
      classificationModel: () => this.classificationModel(),
      noteAttemptAlarm: (at) => {
        this.attemptAlarmAt = at;
      },
      version: () => this.version(),
      sending: this.sending,
    };
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);

      // D1 lacks this mailbox's latest counts: a write failed, or had not
      // finished, before the object stopped.
      if (ctx.storage.kv.get<number>(COUNTS_VERSION_KEY) !== this.version()) {
        void this.syncInboxCounts();
      }
    });
  }

  fetch(request: Request) {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("WebSocket upgrade required", { status: 426 });
    }

    // JMAP EventSource streams; the Worker holding one checks its token.
    if (request.headers.get("x-openworkspace-jmap") === "1") {
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1], [JMAP_SOCKET_TAG]);

      return new Response(null, { status: 101, webSocket: pair[0] });
    }

    const userId = request.headers.get("x-openworkspace-user-id");
    const sessionId = request.headers.get("x-openworkspace-session-id");

    const sessionTokenHash = request.headers.get(
      "x-openworkspace-session-token-hash"
    );

    if (!userId || !sessionId || !sessionTokenHash) {
      return new Response("Authentication required", { status: 401 });
    }

    const requestedVisibility = request.headers.get(
      "x-openworkspace-visibility"
    );

    const visibility = requestedVisibility === "hidden" ? "hidden" : "visible";
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment({
      userId,
      sessionId,
      sessionTokenHash,
      visibility,
      presenceUpdatedAt: Date.now(),
    } satisfies MailboxSocketAttachment);
    this.state.acceptWebSocket(server, [SESSION_SOCKET_TAG]);
    // The client compares this with the versions of the data it already
    // has, and refetches only what is older.
    server.send(mailboxRealtimeUpdate(this.version(), this.countsBookmark));

    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    const parsed = visibilitySchema.safeParse(message);

    if (!parsed.success) return;
    const visibility = parsed.data;
    const attachment = socketAttachment(socket);

    if (!attachment) return;
    socket.serializeAttachment({
      ...attachment,
      visibility,
      presenceUpdatedAt: Date.now(),
    } satisfies MailboxSocketAttachment);
  }

  webSocketClose(socket: WebSocket, code: number, reason: string) {
    socket.close(code, reason);
  }

  webSocketError(socket: WebSocket) {
    socket.close(1011, "Realtime connection failed");
  }

  async deleteMailboxData() {
    for (const socket of this.state.getWebSockets()) {
      socket.close(1001, "Mailbox deleted");
    }

    this.recentParticipantSources = null;
    this.writtenCounts = null;
    await this.state.storage.deleteAll();
  }

  async pushDestination(messageId: string, userId: string) {
    const messageState = this.db
      .select({
        conversationId: conversations.id,
        mailboxState: conversations.mailboxState,
        folderId: conversations.folderId,
        readByUserId: emailReadStates.userId,
      })
      .from(emails)
      .innerJoin(conversations, eq(emails.conversationId, conversations.id))
      .leftJoin(
        emailReadStates,
        and(
          eq(emailReadStates.emailId, emails.id),
          eq(emailReadStates.userId, userId)
        )
      )
      .where(eq(emails.id, messageId))
      .get();

    if (messageState?.mailboxState !== "active" || messageState.readByUserId) {
      return null;
    }

    const visibleAfter = Date.now() - PRESENCE_TTL_MS;

    if ((await this.authorizedSockets({ userId, visibleAfter })).length) {
      return null;
    }

    return {
      conversationId: messageState.conversationId,
      folder: conversationFolder(messageState),
    };
  }

  private async authorizedSockets(filter?: {
    userId: string;
    visibleAfter: number;
  }) {
    const sockets = this.state
      .getWebSockets(SESSION_SOCKET_TAG)
      .flatMap((socket) => {
        const attachment = socketAttachment(socket);

        if (attachment) {
          if (
            filter &&
            (attachment.userId !== filter.userId ||
              attachment.visibility !== "visible" ||
              attachment.presenceUpdatedAt < filter.visibleAfter)
          ) {
            return [];
          }

          return [{ socket, attachment }];
        }

        socket.close(1008, "Realtime authorization expired");

        return [];
      });

    if (!sockets.length) return sockets;

    const mailboxId = this.state.id.name;

    if (!mailboxId) {
      for (const { socket } of sockets) {
        socket.close(1008, "Mailbox identity is unavailable");
      }

      return [];
    }

    const sessionIds = [
      ...new Set(sockets.map(({ attachment }) => attachment.sessionId)),
    ];

    const validSessions = await listActiveMailboxSessions(
      this.env.DB,
      mailboxId,
      sessionIds,
      Date.now()
    );

    const validSessionsById = new Map(
      validSessions.map((session) => [session.id, session])
    );

    return sockets.flatMap(({ socket, attachment }) => {
      const session = validSessionsById.get(attachment.sessionId);

      if (
        session?.userId === attachment.userId &&
        session.tokenHash === attachment.sessionTokenHash
      ) {
        return [{ socket, attachment }];
      }

      socket.close(1008, "Realtime authorization expired");

      return [];
    });
  }

  /**
   * Announces the current version to the mailbox's sockets once
   * `countsWritten` (the inbox counts write the change started, in parallel
   * with authorizing the sockets) settled, with that write's bookmark.
   */
  private async broadcastUpdate(countsWritten: Promise<void>) {
    let sockets: Awaited<ReturnType<MailboxDO["authorizedSockets"]>>;

    try {
      sockets = await this.authorizedSockets();
    } catch {
      try {
        sockets = await this.authorizedSockets();
      } catch (error) {
        // Closing forces clients to reconnect and refresh instead of silently
        // losing the only invalidation now that there is no polling fallback.
        for (const socket of this.state.getWebSockets(SESSION_SOCKET_TAG)) {
          socket.close(
            1011,
            "Realtime authorization is temporarily unavailable"
          );
        }

        throw error;
      }
    }

    if (!sockets.length) return;
    await countsWritten;

    for (const { socket } of sockets) {
      try {
        socket.send(mailboxRealtimeUpdate(this.version(), this.countsBookmark));
      } catch {
        socket.close(1011, "Could not deliver realtime event");
      }
    }
  }

  /**
   * The change counter that realtime updates carry (`update:<version>`).
   * Reads return it so clients can tell whether their data already has a
   * change they are told about. It moves only with an announcement web
   * clients hear: a change only JMAP sees (a draft's autosave) would make
   * a client's next own change look like someone else's.
   */
  private version() {
    return (
      this.state.storage.kv.get<number>(WEB_VERSION_KEY) ?? currentSeq(this.db)
    );
  }

  /**
   * Copies the inbox counts to D1 (`mailbox_counts`), where mailbox lists
   * read them without waking this object. Writes run one at a time in the
   * background; changes made during one are written by the next, so D1 ends
   * at the latest counts. Settles once D1 has them (failures are logged and
   * retried by the next change or start).
   */
  private syncInboxCounts(recount = true) {
    // A version-only announcement must never downgrade a pending recount.
    this.pendingCounts = recount
      ? "recount"
      : (this.pendingCounts ?? "version");

    if (!this.countsWrite) {
      // Started after the assignment, so its `finally` clears this one.
      this.countsWrite = Promise.resolve().then(() => this.writeInboxCounts());
      this.state.waitUntil(this.countsWrite);
    }

    return this.countsWrite;
  }

  private async writeInboxCounts() {
    const mailboxId = this.state.id.name;

    try {
      if (!mailboxId) return;

      while (this.pendingCounts) {
        const recount = this.pendingCounts === "recount";
        this.pendingCounts = null;
        const version = this.version();
        // oxlint-disable-next-line eslint/no-await-in-loop -- commit versions to D1 in order
        this.countsBookmark = await this.writeInboxVersion(
          mailboxId,
          version,
          recount
        );
        this.state.storage.kv.put(COUNTS_VERSION_KEY, version);
      }
    } catch (error) {
      // The stored version stays behind, so the next start writes them again.
      this.pendingCounts = "recount";
      this.writtenCounts = null;
      console.error("Could not write mailbox counts to D1", error);
    } finally {
      this.countsWrite = null;
    }
  }

  private async writeInboxVersion(
    mailboxId: string,
    version: number,
    recount: boolean
  ) {
    if (!recount) {
      const advanced = await advanceInboxCountsVersion(
        this.env.DB,
        mailboxId,
        version
      );

      if (advanced) return advanced.bookmark;
      // The row is missing in D1. Rebuild the counts and all per-person rows.
      this.writtenCounts = null;
    }

    const counts = readInboxCounts(this.db);

    const bookmark = await writeInboxCounts(this.env.DB, {
      mailboxId,
      version,
      counts,
      previous: this.writtenCounts,
    });

    this.writtenCounts = counts;

    return bookmark;
  }

  /** See `MailboxContext.announce`. */
  private announce({
    web = true,
    push = true,
    delivered = false,
    inboxChanged = true,
  } = {}) {
    bumpJmapState(this.db);
    let countsWritten = Promise.resolve();

    if (web) {
      this.state.storage.kv.put(WEB_VERSION_KEY, currentSeq(this.db));
      countsWritten = this.syncInboxCounts(inboxChanged);
      this.state.waitUntil(
        this.broadcastUpdate(countsWritten).catch((error) => {
          console.error("Could not authorize realtime delivery", error);
        })
      );
    }

    this.announceJmapState(push, delivered);

    return countsWritten;
  }

  /** Tells JMAP EventSource streams and (unless `push` is false) push subscribers the new state. */
  private announceJmapState(push: boolean, delivered: boolean) {
    const mailboxId = this.state.id.name;

    if (!mailboxId) return;
    const state = jmapState(this.db);
    const message: JmapStateMessage = { state, delivered };

    for (const socket of this.state.getWebSockets(JMAP_SOCKET_TAG)) {
      try {
        socket.send(JSON.stringify(message));
      } catch {
        socket.close(1011, "Could not deliver realtime event");
      }
    }

    if (!push) return;

    const job: MailboxPushJob = {
      type: "jmap-state",
      mailboxId,
      state,
      delivered,
      occurredAt: Date.now(),
    };

    this.state.waitUntil(
      this.env.PUSH_NOTIFICATIONS.send(job).catch((error) => {
        console.error("Could not queue JMAP push", error);
      })
    );
  }

  listConversations(
    userId: string,
    folderId: string,
    limit: number,
    cursor: ConversationCursorPosition | null,
    search: string | undefined,
    unreadOnly = false,
    draftSenders?: DraftSenders
  ) {
    const page: ConversationPage | null = mailboxViews.listConversations(
      this.context,
      userId,
      folderId,
      limit,
      cursor,
      search,
      unreadOnly,
      draftSenders
    );

    return page;
  }

  getFolder(id: string) {
    return mailboxFolders.getFolder(this.context, id);
  }

  createFolder(id: string, name: string) {
    return mailboxFolders.createFolder(this.context, id, name);
  }

  renameFolder(id: string, name: string) {
    return mailboxFolders.renameFolder(this.context, id, name);
  }

  deleteFolder(id: string) {
    return mailboxFolders.deleteFolder(this.context, id);
  }

  reorderFolders(folderIds: string[]) {
    return mailboxFolders.reorderFolders(this.context, folderIds);
  }

  listRules() {
    return mailboxRules.listRules(this.context);
  }

  createRule(input: RuleInput) {
    return mailboxRules.createRule(this.context, input);
  }

  setRuleEnabled(id: string, enabled: boolean) {
    return mailboxRules.setRuleEnabled(this.context, id, enabled);
  }

  updateRule(id: string, input: Omit<RuleInput, "enabled">) {
    return mailboxRules.updateRule(this.context, id, input);
  }

  deleteRule(id: string) {
    return mailboxRules.deleteRule(this.context, id);
  }

  reorderRules(ruleIds: string[]) {
    return mailboxRules.reorderRules(this.context, ruleIds);
  }

  testRule(rule: Pick<RuleInput, "match" | "conditions">) {
    return mailboxRules.testRule(this.context, rule);
  }

  getMailboxAiSettings() {
    return mailboxRules.getMailboxAiSettings(this.context);
  }

  setMailboxAiConfiguration(configuration: MailboxAiConfiguration) {
    return mailboxRules.setMailboxAiConfiguration(this.context, configuration);
  }

  listDrafts(userId: string) {
    return mailboxDrafts.listDrafts(this.context, userId);
  }

  /** The person's drafts with the mailbox version they reflect, for clients that refresh by it. */
  versionedDrafts(userId: string) {
    return {
      drafts: mailboxDrafts.listDrafts(this.context, userId),
      version: this.version(),
    };
  }

  getDraft(userId: string, id: string) {
    return mailboxDrafts.getDraft(this.context, userId, id);
  }

  draftForEditor(userId: string, id: string) {
    return mailboxDrafts.draftForEditor(this.context, userId, id);
  }

  getDraftAttachments(userId: string, id: string) {
    return (
      this.db
        .select({ files: drafts.attachments })
        .from(drafts)
        .where(and(eq(drafts.userId, userId), eq(drafts.id, id)))
        .get()?.files ?? []
    );
  }

  saveDraft(
    userId: string,
    input: DraftInput,
    expectedVersion: number,
    copiedKeys: string[] = []
  ) {
    return mailboxDrafts.saveDraft(
      this.context,
      userId,
      input,
      expectedVersion,
      copiedKeys
    );
  }

  discardDrafts(userId: string, selected: { id: string; version: number }[]) {
    return mailboxDrafts.discardDrafts(this.context, userId, selected);
  }

  deleteDraft(userId: string, id: string, version?: number) {
    return mailboxDrafts.deleteDraft(this.context, userId, id, version);
  }

  holdsDraftFile(userId: string, key: string) {
    return !!this.db
      .select({ id: drafts.id })
      .from(drafts)
      .where(
        and(
          eq(drafts.userId, userId),
          sql`exists (
        select 1 from json_each(${drafts.attachments}) where value ->> 'r2Key' = ${key}
      )`
        )
      )
      .limit(1)
      .get();
  }

  /**
   * Drops what this mailbox keeps for a person who is being erased: their
   * drafts (files queued for deletion), read states and spam undo
   * receipts. Their spam reports and unsubscribes stay, without their id.
   * Repeating it finds nothing more.
   */
  async forgetPerson(userId: string) {
    await mailboxDrafts.discardAllDrafts(this.context, userId);
    this.db.transaction((tx) => {
      tx.delete(emailReadStates)
        .where(eq(emailReadStates.userId, userId))
        .run();
      tx.delete(spamUndoReceipts)
        .where(eq(spamUndoReceipts.userId, userId))
        .run();
      tx.update(senderFeedback)
        .set({ userId: null })
        .where(eq(senderFeedback.userId, userId))
        .run();
      tx.update(unsubscriptions)
        .set({ userId: null })
        .where(eq(unsubscriptions.userId, userId))
        .run();
    });
  }

  forgetDraftFiles(objectKeys: string[]) {
    return mailboxDrafts.forgetDraftFiles(this.context, objectKeys);
  }

  jmapState() {
    return mailboxJmap.jmapState(this.context);
  }

  jmapChanges(input: Parameters<typeof jmapChangeLog>[1]) {
    return mailboxJmap.jmapChanges(this.context, input);
  }

  jmapMailboxes(userId: string, withCounts = true) {
    return mailboxJmap.jmapMailboxes(this.context, userId, withCounts);
  }

  jmapQueryEmails(input: Parameters<typeof queryJmapEmails>[1]) {
    return mailboxJmap.jmapQueryEmails(this.context, input);
  }

  jmapQueryChanges(input: Parameters<typeof mailboxJmap.jmapQueryChanges>[1]) {
    return mailboxJmap.jmapQueryChanges(this.context, input);
  }

  jmapEmails(userId: string, ids: string[], properties?: string[] | null) {
    return jmapEmails(this.context, userId, ids, properties);
  }

  jmapThreads(ids: string[], userId: string) {
    return mailboxJmap.jmapThreads(this.context, ids, userId);
  }

  jmapChangeMailboxes(
    changes: { emailId: string; change: MailboxChange }[],
    by: { userId: string; trustSenders: boolean }
  ) {
    return mailboxJmap.jmapChangeMailboxes(this.context, changes, by);
  }

  listBackupEmails(afterId: string | null, limit: number, newLimit: number) {
    return mailboxBackup.listBackupEmails(
      this.context,
      afterId,
      limit,
      newLimit
    );
  }

  listBackupDrafts(after: mailboxBackup.BackupDraftKey | null) {
    return mailboxBackup.listBackupDrafts(this.context, after);
  }

  backupSettings() {
    return mailboxBackup.backupSettings(this.context);
  }

  restoreSettings(settings: MailboxBackupSettings) {
    return mailboxBackup.restoreSettings(this.context, settings);
  }

  restoreDraft(
    userId: string,
    input: DraftInput,
    restoredSource: Parameters<typeof mailboxBackup.restoreDraft>[3]
  ) {
    return mailboxBackup.restoreDraft(
      this.context,
      userId,
      input,
      restoredSource
    );
  }

  clearBackupHashes() {
    return mailboxBackup.clearBackupHashes(this.context);
  }

  setBackupHashes(hashes: mailboxBackup.BackupHash[]) {
    return mailboxBackup.setBackupHashes(this.context, hashes);
  }

  getEmail(id: string) {
    return (
      this.db.select().from(emails).where(eq(emails.id, id)).all()[0] ?? null
    );
  }

  /** What a message's MCP event says: who, what, when, and whether it is in Spam. */
  getEmailPlace(id: string) {
    return (
      this.db
        .select({
          id: emails.id,
          conversationId: emails.conversationId,
          from: emails.fromJson,
          to: emails.toJson,
          subject: emails.subject,
          timelineAt: emails.timelineAt,
          mailboxState: conversations.mailboxState,
        })
        .from(emails)
        .innerJoin(conversations, eq(emails.conversationId, conversations.id))
        .where(eq(emails.id, id))
        .all()[0] ?? null
    );
  }

  getEmailByMessageId(messageIdHeader: string) {
    return (
      this.db
        .select()
        .from(emails)
        .where(eq(emails.messageIdHeader, messageIdHeader))
        .orderBy(desc(emails.timelineAt))
        .all()[0] ?? null
    );
  }

  hasNewConversationRecipients(
    conversationId: string,
    ownAddress: string,
    recipients: RecipientFields
  ) {
    const history = this.db
      .select({
        fromJson: emails.fromJson,
        toJson: emails.toJson,
        ccJson: emails.ccJson,
        bccJson: emails.bccJson,
        listPostAddress: emails.listPostAddress,
      })
      .from(emails)
      .where(eq(emails.conversationId, conversationId))
      .all();

    return hasNewRecipients({ ownAddress, history, ...recipients });
  }

  getConversation(conversationId: string) {
    return mailboxViews.getConversation(this.context, conversationId);
  }

  getConversationSnapshot(conversationId: string) {
    return mailboxViews.getConversationSnapshot(this.context, conversationId);
  }

  getConversationPageSnapshot(
    conversationId: string,
    userId: string,
    limit: number,
    cursor: ConversationCursorPosition | null
  ) {
    return mailboxViews.getConversationPageSnapshot(
      this.context,
      conversationId,
      userId,
      limit,
      cursor
    );
  }

  getConversationView(
    conversationId: string,
    userId: string,
    limit: number,
    cursor: ConversationCursorPosition | null,
    includeReplyDraft: boolean,
    matchId?: string
  ) {
    return mailboxViews.getConversationView(
      this.context,
      conversationId,
      userId,
      limit,
      cursor,
      includeReplyDraft,
      matchId
    );
  }

  getMessageSenderView(emailId: string) {
    return mailboxViews.getMessageSenderView(this.context, emailId);
  }

  getAttachment(emailId: string, attachmentId: string) {
    return mailboxViews.getAttachment(this.context, emailId, attachmentId);
  }

  getRawMimeKey(emailId: string) {
    return (
      this.db
        .select({ key: emails.rawMimeR2Key })
        .from(emails)
        .where(eq(emails.id, emailId))
        .get()?.key ?? null
    );
  }

  async completeOfficePreview(
    emailId: string,
    attachmentId: string,
    sourceKey: string,
    status: "ready" | "failed"
  ) {
    const attachments = mailboxViews.emailAttachments(this.context, emailId);

    const file = attachments.find(
      (attachment) =>
        attachment.id === attachmentId && attachment.r2Key === sourceKey
    );

    if (!file) {
      // Conversion may finish after permanent deletion already removed its
      // objects: queue the PDF before the queue acknowledges, so an R2
      // outage can't orphan it.
      await mailboxStorage.forgetObjects(this.context, [
        officePreviewKey(sourceKey),
      ]);

      return false;
    }

    if (file.pdfPreviewStatus !== "pending") return true;
    this.db
      .update(emails)
      .set({
        attachmentsJson: attachments.map((attachment) =>
          attachment.id === attachmentId
            ? { ...attachment, pdfPreviewStatus: status }
            : attachment
        ),
      })
      .where(eq(emails.id, emailId))
      .run();
    void this.announce({ inboxChanged: false });

    return true;
  }

  suggestRecipients(ownAddress: string, query: string, limit: number) {
    this.recentParticipantSources ??= this.db
      .select({
        fromJson: emails.fromJson,
        toJson: emails.toJson,
        ccJson: emails.ccJson,
        bccJson: emails.bccJson,
      })
      .from(emails)
      .orderBy(desc(emails.timelineAt), desc(emails.id))
      .limit(500)
      .all();

    const candidates = suggestParticipants(
      this.recentParticipantSources,
      ownAddress,
      query
    );

    if (!candidates.length) return [];

    const patterns = candidates.flatMap((row) => blockPatternsFor(row.address));

    const flagged = this.db
      .select({ address: senders.address })
      .from(senders)
      .where(
        and(
          inJsonList(senders.address, patterns),
          or(isNotNull(senders.blockedAt), isNotNull(senders.reportedAt))
        )
      )
      .all();

    const excluded = new Set(flagged.map((row) => row.address));

    return candidates
      .filter(
        (row) =>
          !blockPatternsFor(row.address).some((pattern) =>
            excluded.has(pattern)
          )
      )
      .slice(0, limit);
  }

  listFolders(userId: string) {
    return mailboxViews.listFolders(this.context, userId);
  }

  startupView(
    userId: string,
    folderId: string,
    limit: number,
    draftSenders?: DraftSenders
  ) {
    return mailboxViews.startupView(
      this.context,
      userId,
      folderId,
      limit,
      draftSenders
    );
  }

  folderView(userId: string) {
    return mailboxViews.folderView(this.context, userId);
  }

  getFolderCounts(userId: string, folderId: string) {
    return mailboxViews.getFolderCounts(this.context, userId, folderId);
  }

  setMessageRead(userId: string, emailId: string, isRead: boolean) {
    return mailboxViews.setMessageRead(this.context, userId, emailId, isRead);
  }

  setReadStates(
    userId: string,
    changes: { emailId: string; isRead: boolean }[]
  ) {
    return mailboxViews.setReadStates(this.context, userId, changes);
  }

  bulkSetConversationRead(
    userId: string,
    conversationIds: string[],
    isRead: boolean
  ) {
    return mailboxViews.bulkSetConversationRead(
      this.context,
      userId,
      conversationIds,
      isRead
    );
  }

  enqueueInbound(input: InboundDeliveryInput) {
    return mailboxInbound.enqueueInbound(this.context, input);
  }

  async insertEmail(input: NewEmail) {
    const email = prepareOfficePreviews(input);

    if (hasPendingOfficePreviews(email)) {
      await this.scheduleAlarm(Date.now() + ALARM_WAKE_DELAY_MS);
    }

    this.db.transaction((tx) => {
      storeEmail(tx, this.state.storage.sql, email);
    });
    this.recentParticipantSources = null;
    void this.syncInboxCounts();

    return this.getEmail(email.id);
  }

  findImported(
    emailId: string,
    original: Pick<ImportOriginal, "emailId" | "conversationId"> | null,
    conversationId: string | null,
    copy?: mailboxImport.ImportCopyKey | null
  ) {
    return mailboxImport.findImported(
      this.context,
      emailId,
      original,
      conversationId,
      copy
    );
  }

  importMessage(input: ImportMessageInput) {
    return mailboxImport.importMessage(this.context, input);
  }

  finishImport() {
    return mailboxImport.finishImport(this.context);
  }

  /** The model from openworkspace.json; tests substitute one on the instance. */
  protected classificationModel() {
    return aiModel(this.env, "classification");
  }

  setEmailSenderIntel(
    emailId: string,
    intel: SenderIntel,
    replacesCheckedAt: number | null = null
  ) {
    return senderSafety.setEmailSenderIntel(
      this.context,
      emailId,
      intel,
      replacesCheckedAt
    );
  }

  getSenderHistory(addresses: string[]) {
    return senderSafety.getSenderHistory(this.context, addresses);
  }

  getMessageSafetyContext(addresses: string[], listKeys: string[]) {
    return senderSafety.getMessageSafetyContext(
      this.context,
      addresses,
      listKeys
    );
  }

  recordUnsubscription(input: {
    listKey: string;
    emailId: string;
    method: Unsubscription["method"];
    status: Unsubscription["status"];
    target: string | null;
    detail: string | null;
    userId: string;
  }) {
    return senderSafety.recordUnsubscription(this.context, input);
  }

  blockSender(pattern: string, moveExisting: boolean) {
    return senderSafety.blockSender(this.context, pattern, moveExisting);
  }

  moveSenderToSpam(pattern: string) {
    return senderSafety.moveSenderToSpam(this.context, pattern);
  }

  unblockSender(pattern: string) {
    return senderSafety.unblockSender(this.context, pattern);
  }

  listBlockedSenders() {
    return senderSafety.listBlockedSenders(this.context);
  }

  setSenderTrusted(address: string, trusted: boolean) {
    return senderSafety.setSenderTrusted(this.context, address, trusted);
  }

  reportSpam(input: Parameters<typeof senderSafety.reportSpam>[1]) {
    return senderSafety.reportSpam(this.context, input);
  }

  markNotSpam(input: Parameters<typeof senderSafety.markNotSpam>[1]) {
    return senderSafety.markNotSpam(this.context, input);
  }

  submitOutgoing(input: NewEmail, userId: string, draft?: SendingDraft) {
    return mailboxOutbound.submitOutgoing(this.context, input, userId, draft);
  }

  resendOutgoing(id: string, origin: string) {
    return mailboxOutbound.resendOutgoing(this.context, id, origin);
  }

  async seedMailbox(
    folderValues: NewFolder[],
    emailValues: NewEmail[],
    conversationValues: {
      id: string;
      mailboxState?: MailboxState;
      folderId?: string | null;
    }[] = [],
    senderValues: (typeof senders.$inferInsert)[] = []
  ) {
    this.db.transaction((tx) => {
      // Prior history first: seeded messages then add to it exactly once.
      for (const sender of senderValues) {
        tx.insert(senders).values(sender).onConflictDoNothing().run();
      }

      // Seeding sets the folder order afresh: seeded folders at their places,
      // system folders at their defaults (so a demo login undoes a reorder).
      tx.delete(systemFolderOrder).run();

      for (const folder of folderValues) {
        tx.insert(folders)
          .values(folder)
          .onConflictDoUpdate({
            target: folders.id,
            set: { sortOrder: folder.sortOrder },
          })
          .run();
      }

      for (const email of emailValues) {
        storeEmail(tx, this.state.storage.sql, email);
      }

      for (const conversation of conversationValues) {
        fileConversations(
          this.state.storage.sql,
          [conversation.id],
          {
            mailboxState: conversation.mailboxState,
            folderId: conversation.folderId,
          },
          { stored: true }
        );
      }
    });
    this.recentParticipantSources = null;
    await this.syncInboxCounts();
    this.scheduleRetention();

    return { folders: folderValues.length, emails: emailValues.length };
  }

  /**
   * Demo logins start from the same safety state every time: no reports,
   * unsubscribes or trust, and only the seeded blocks.
   */
  resetDemoSafetyState(input: {
    emailIds: string[];
    blockedPatterns: { pattern: string; at: number }[];
  }) {
    this.db.transaction(() => {
      this.db
        .update(emails)
        .set({ reportLabel: null })
        .where(inJsonList(emails.id, input.emailIds))
        .run();
      this.db.delete(unsubscriptions).run();
      this.db.delete(senderFeedback).run();
      this.db
        .update(senders)
        .set({ trustedAt: null, reportedAt: null, blockedAt: null })
        .run();

      for (const block of input.blockedPatterns) {
        setSenderBlocked(this.db, block.pattern, block.at);
      }
    });
    this.recentParticipantSources = null;
  }

  /**
   * Moves conversations still in `sourceFolderId` (a stale selection can't
   * overwrite a teammate's newer move), as `by.userId` asks, trusting the
   * senders it takes out of Spam only with `by.trustSenders`: see
   * `placeConversations` (no `by.userId`, no verdict: an Undo). Null when
   * a folder is missing.
   */
  async bulkUpdateConversations(
    conversationIds: string[],
    sourceFolderId: string,
    update: ConversationUpdate,
    by: {
      userId: string | null;
      trustSenders: boolean;
      undo?: boolean;
      offerUndo?: boolean;
    }
  ) {
    // A custom folder is a classification inside the active Inbox
    // distribution, so assigning one also restores the conversation.
    const mailboxState =
      update.mailboxState ?? (update.folderId ? "active" : undefined);

    const workspaceBlocks = await blocksForLeavingSpam(this.context, [
      { conversationIds, mailboxState },
    ]);

    const sourceFolder = mailboxFolders.getFolder(this.context, sourceFolderId);

    if (!sourceFolder) return null;

    if (update.folderId) {
      const targetFolder = mailboxFolders.getFolder(
        this.context,
        update.folderId
      );

      if (!targetFolder || targetFolder.kind !== "custom") return null;
    }

    const move = (beforeMerge?: (target: string) => void) =>
      placeConversations(
        this.context,
        conversationIds,
        { mailboxState, folderId: update.folderId },
        {
          only: folderMembership(sourceFolder),
          ...by,
          workspaceBlocks,
          beforeMerge,
        }
      );

    if (
      by.offerUndo &&
      by.userId &&
      (mailboxState === "spam" ||
        (sourceFolderId === "spam" &&
          (mailboxState === "active" || mailboxState === "archive")))
    ) {
      return withSpamUndo(this.context, by.userId, conversationIds, move);
    }

    return { ...move(), undoId: null };
  }

  undoSpamDecision(userId: string, id: string) {
    return this.state.blockConcurrencyWhile(() =>
      undoSpam(this.context, userId, id)
    );
  }

  permanentlyDeleteEmails(ids: string[]) {
    return mailboxStorage.permanentlyDeleteEmails(this.context, ids);
  }

  permanentlyDeleteConversations(
    conversationIds: string[],
    fromState: RetentionFolder = "trash"
  ) {
    return mailboxStorage.permanentlyDeleteConversations(
      this.context,
      conversationIds,
      fromState
    );
  }

  updateTransport(id: string, update: TransportUpdate) {
    return mailboxOutbound.updateTransport(this.context, id, update);
  }

  recordDeliveryStatus(
    messageIdHeader: string,
    status: RecipientDeliveryStatus
  ) {
    return mailboxOutbound.recordDeliveryStatus(
      this.context,
      messageIdHeader,
      status
    );
  }

  /**
   * The mailbox's background work, in the order a wake runs it: what an
   * import left to announce; files to delete (first, so a delivery that keeps
   * failing can't hold them back); deliveries to process; Trash and Spam to
   * empty; Office previews to queue (last, with the mail just stored). Each
   * says when it is next due, which sets the alarm.
   */
  private backgroundWork() {
    const m = this.context;

    const earliest = (
      table: typeof pendingInbound | typeof pendingObjectDeletions
    ) =>
      this.db
        .select({ at: min(table.nextAttemptAt) })
        .from(table)
        .get()
        ?.at?.getTime() ?? null;

    return [
      {
        nextDue: () => null,
        run: async () => {
          await mailboxImport.finishImport(m);
        },
      },
      {
        nextDue: () => nextSpamUndoExpiry(m),
        run: (now) => expireSpamUndo(m, now),
      },
      {
        nextDue: () => earliest(pendingObjectDeletions),
        run: (now) => mailboxStorage.processObjectDeletionJobs(m, now),
      },
      {
        nextDue: () => earliest(pendingInbound),
        run: (now) => mailboxInbound.processInboundJobs(m, now),
      },
      {
        nextDue: () => mailboxStorage.nextRetentionAt(m),
        run: (now) => mailboxStorage.processRetention(m, now),
      },
      {
        nextDue: () => nextOfficePreviewAttempt(this.db) ?? null,
        run: () =>
          dispatchOfficePreviewJobs(
            this.db,
            this.env,
            this.state.id.name ?? "unknown-mailbox"
          ),
      },
    ] satisfies {
      nextDue: () => number | null;
      run: (now: number) => void | Promise<void>;
    }[];
  }

  /**
   * Runs the background work that is due. One kind failing doesn't stop
   * the others; the first failure is rethrown after the next wake is set,
   * so the platform retries the alarm.
   */
  async alarm() {
    const now = Date.now();
    const failures: { error: unknown }[] = [];

    for (const work of this.backgroundWork()) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- in order: see backgroundWork
        await work.run(now);
      } catch (error) {
        failures.push({ error });
      }
    }

    await this.scheduleRemainingWork();

    if (failures[0]) throw failures[0].error;
  }

  /** When the earliest background work is due, or null. */
  private nextDueWork() {
    const due = this.backgroundWork().flatMap((work) => {
      const at = work.nextDue();

      return at === null ? [] : [at];
    });

    return due.length > 0 ? Math.min(...due) : null;
  }

  /**
   * Schedules the next wake for the work left. A wake set only for a parse
   * that might never finish (`recordInboundAttempt`) is replaced by the real
   * next due time, or removed when nothing is due, so a stored message does
   * not cause an empty wake. Any other alarm is only moved earlier.
   */
  private async scheduleRemainingWork() {
    const { attemptAlarmAt } = this;
    this.attemptAlarmAt = null;
    const current = await this.state.storage.getAlarm();
    // Read after the await, so nothing changes between the read and the write.
    const nextAttemptAt = this.nextDueWork();

    const wakeAt =
      nextAttemptAt === null
        ? null
        : Math.max(Date.now() + ALARM_WAKE_DELAY_MS, nextAttemptAt);

    const ownWake =
      current !== null &&
      current === attemptAlarmAt &&
      // Imported mail waits for this alarm to be announced.
      !this.state.storage.kv.get<boolean>(IMPORT_PENDING_KEY);

    if (ownWake) {
      await (wakeAt === null
        ? this.state.storage.deleteAlarm()
        : this.state.storage.setAlarm(wakeAt));
    } else if (wakeAt !== null) {
      await this.scheduleAlarm(wakeAt);
    }
  }

  emptyFolder(state: RetentionFolder) {
    return mailboxStorage.emptyFolder(this.context, state);
  }

  /**
   * Call after mail enters Trash or Spam: wakes when the oldest there is due.
   * Only moves the alarm earlier, so it can run beside `scheduleRemainingWork`.
   */
  private scheduleRetention() {
    const at = mailboxStorage.nextRetentionAt(this.context);

    if (at === null) return;
    this.state.waitUntil(
      this.scheduleAlarm(Math.max(Date.now() + ALARM_WAKE_DELAY_MS, at))
    );
  }

  getAutoReply() {
    return autoReplies.getAutoReply(this.context);
  }

  setAutoReply(input: AutoReplyInput, userId: string) {
    return autoReplies.setAutoReply(this.context, input, userId);
  }

  turnOffAutoReply(userId: string) {
    return autoReplies.turnOffAutoReply(this.context, userId);
  }

  private async scheduleAlarm(at: number) {
    const current = await this.state.storage.getAlarm();

    if (current === null || current > at) await this.state.storage.setAlarm(at);
  }

  /**
   * Message-ID is intentionally non-unique. Ordered header arrays decide which
   * locally known copy is the parent; References fall back newest-to-oldest.
   *
   * Anyone can send mail that copies a Message-ID, so among the copies of
   * one Message-ID:
   * 1. a message this mailbox sent comes first: its Message-ID is the one
   *    the counterparty's reply names, and a stranger's copy of it must not
   *    take that reply (into Spam, say);
   * 2. then a copy whose conversation is outside Spam and Trash, so a copy
   *    in Spam is picked only when every copy is in Spam or Trash;
   * 3. then the newest.
   */
  resolveParent(inReplyTo: string[], references: string[]) {
    const candidates = [...new Set([...inReplyTo, ...references])];

    if (!candidates.length) return null;

    const rows = this.db
      .select({ email: emails, mailboxState: conversations.mailboxState })
      .from(emails)
      .leftJoin(conversations, eq(conversations.id, emails.conversationId))
      // One bound list: In-Reply-To and References can name 200 ids together.
      .where(inJsonList(emails.messageIdHeader, candidates))
      .orderBy(desc(emails.timelineAt))
      .all();

    const rank = (row: (typeof rows)[number]) =>
      (row.email.direction === "outgoing" ? 0 : 2) +
      (row.mailboxState === "spam" || row.mailboxState === "trash" ? 1 : 0);

    const byMessageId = new Map<string, (typeof rows)[number]>();

    // Rows are newest first, so a later row replaces a kept one only when it ranks better.
    for (const row of rows) {
      const messageId = row.email.messageIdHeader;

      if (!messageId) continue;
      const kept = byMessageId.get(messageId);

      if (!kept || rank(row) < rank(kept)) byMessageId.set(messageId, row);
    }

    for (const messageId of [...inReplyTo, ...references.toReversed()]) {
      const row = byMessageId.get(messageId);

      if (row) return row.email;
    }

    return null;
  }
}

export function mailboxStub(env: Env, mailboxId: string) {
  return env.MAILBOX.getByName(mailboxId);
}
