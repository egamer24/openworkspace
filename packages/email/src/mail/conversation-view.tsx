import {
  Button,
  cn,
  restoreFocus,
  useConfirm,
  useDelayedPending,
} from "@open-workspace/core/ui";
import {
  ChevronUp,
  CircleAlert,
  Forward,
  LoaderCircle,
  RotateCw,
} from "lucide-react";
import { useQueryState } from "nuqs";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";

import { baseSubject } from "../../shared/mail";
import { ConversationLoadingSkeleton } from "./conversation-loading-skeleton";
import {
  ConversationHeading,
  ConversationMessage,
} from "./conversation-message";
import { ConversationReply, ReplyActionIcon } from "./conversation-reply";
import type { ReplyHandle, SentReply } from "./conversation-reply";
import { mailSearchParams } from "./mail-search-params";
import { actionButtonLabel } from "./message-actions";
import type { MessageHandlers } from "./message-actions";
import {
  OriginalMessageSheet,
  originalSourceUrl,
} from "./original-message-sheet";
import { notifyOutboundResult } from "./outbound-notification";
import { canUnsubscribe } from "./sender-actions";
import type { SenderActions } from "./sender-actions";
import type {
  ConversationSummary,
  Mailbox,
  MessageDetail,
  ReplySource,
  ReplyAction,
  ReplyActionMode,
} from "./types";
import { useDiscardDraft } from "./use-drafts";
import type { SavedDraft } from "./use-drafts";
import { useResendMessage, useSetMessageRead } from "./use-mail-data";

/** How long a sent reply's box waits for the reply to show in the thread. */
const SENT_REPLY_WAIT_MS = 5000;

type ReplySelection = {
  parentId: string;
  mode: ReplyActionMode;
  /** The saved draft it reopened, if it did. */
  draftId?: string;
};

export function ConversationView({
  messages,
  matchId,
  matchQuoted,
  pinnedId,
  replyDraft,
  replyDraftSource,
  refreshing,
  openFromDrafts,
  messageCount,
  hasOlderMessages,
  loadingOlder,
  olderMessagesError,
  loading,
  error,
  mailbox,
  onRetry,
  onLoadOlder,
  onForward,
  onOpenConversation,
  senderActions,
  reportable = false,
  summary,
}: {
  messages: MessageDetail[];
  matchId?: string;
  matchQuoted: boolean;
  pinnedId?: string;
  replyDraft: SavedDraft | null;
  replyDraftSource: ReplySource | null;
  refreshing: boolean;
  openFromDrafts: boolean;
  messageCount: number;
  hasOlderMessages: boolean;
  loadingOlder: boolean;
  olderMessagesError: boolean;
  loading: boolean;
  error?: string;
  mailbox?: Mailbox;
  onRetry: () => void;
  onLoadOlder: () => void;
  onForward: (message: MessageDetail) => void;
  onOpenConversation: (conversationId: string) => void;
  /** Unsubscribe, block, report and filter actions with their dialogs. */
  senderActions?: SenderActions;
  /** Reporting moves the conversation to Spam, so it fits received mail outside Spam and Trash. */
  reportable?: boolean;
  /** The list's row for this conversation, shown while it loads. */
  summary?: ConversationSummary;
}) {
  const [replySelection, setReplySelection] = useState<ReplySelection | null>(
    null
  );

  // The original-message sheet is ?original=<message id>, opened as an
  // entry of its own, so the system Back button closes it.
  const [originalMessageId, setOriginalMessageId] = useQueryState(
    "original",
    mailSearchParams.original
  );

  // The shortcut opens it where the conversation is now.
  const openOriginal = useEffectEvent(
    (id: string) => void setOriginalMessageId(id)
  );

  const replyRegion = useRef<HTMLDivElement>(null);
  const reply = useRef<ReplyHandle>(null);
  const discardDraft = useDiscardDraft();

  function replyParent(id?: string | null) {
    const parent =
      messages.find((message) => message.id === id) ??
      (replyDraftSource?.id === id ? replyDraftSource : null);

    return parent?.replyPlan.actions.length ? parent : null;
  }

  const replyDraftParent = replyParent(replyDraft?.sourceEmailId);

  const [openedDraftId, setOpenedDraftId] = useState<string | null>(null);

  // While reopening a cached reply, keep its box in place. If a different
  // revision comes back, start the editable session from that revision.
  const [checkingVersion, setCheckingVersion] = useState(
    refreshing && replyDraft ? replyDraft.version : null
  );

  const [editorRevision, setEditorRevision] = useState(0);

  if (checkingVersion !== null && !refreshing) {
    setCheckingVersion(null);

    if (replyDraft && replyDraft.version !== checkingVersion) {
      setEditorRevision(replyDraft.version);
      setOpenedDraftId(null);
      setReplySelection(null);
    }
  }

  // A sent reply's box, kept (inert) until the message is in the thread,
  // then both change at once: the conversation keeps its height and scroll.
  const [sentReplyId, setSentReplyId] = useState<string | null>(null);
  // The sent box's height, which the Reply buttons in its place keep: the
  // reply shows above them and nothing scrolls back up as the box goes.
  const [sentBoxHeight, setSentBoxHeight] = useState<number | null>(null);

  if (sentReplyId && messages.some((message) => message.id === sentReplyId)) {
    setSentReplyId(null);
    setReplySelection(null);
  }

  // Not shown soon (the conversation couldn't be read again): the box goes.
  useEffect(() => {
    if (!sentReplyId) return;

    const timer = setTimeout(() => {
      setSentReplyId(null);
      setReplySelection(null);
    }, SENT_REPLY_WAIT_MS);

    return () => clearTimeout(timer);
  }, [sentReplyId]);

  if (
    replyDraft?.replyMode &&
    replyDraftParent &&
    !replySelection &&
    openedDraftId !== replyDraft.id
  ) {
    setOpenedDraftId(replyDraft.id);
    setReplySelection({
      parentId: replyDraftParent.id,
      mode: replyDraft.replyMode,
      draftId: replyDraft.id,
    });
  }

  // The reopened draft was discarded elsewhere (the Drafts list, another
  // tab): its reply box closes rather than save into a draft that's gone.
  const reopenedDraftId = replySelection?.draftId;

  if (reopenedDraftId && !sentReplyId && replyDraft?.id !== reopenedDraftId) {
    setReplySelection(null);
  }

  const canShowOriginal = (message: MessageDetail) =>
    Boolean(mailbox && message.hasOriginal);

  // ⌥⌘U (Ctrl+Alt+U elsewhere) opens the latest original in the thread.
  const shortcutTarget = [...messages].reverse().find(canShowOriginal);
  const shortcutTargetId = shortcutTarget?.id;
  const resendMessage = useResendMessage();
  const setMessageRead = useSetMessageRead({ mailboxId: mailbox?.id });

  // Picking Reply or opening a Drafts row takes the person to the editor.
  // Reopening an ordinary conversation keeps the reader where it opened.
  useEffect(() => {
    if (!replySelection || checkingVersion !== null) return;

    if (replySelection.draftId && !openFromDrafts) return;
    const region = replyRegion.current;
    region?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    region
      ?.querySelector<HTMLElement>("[data-composer-editor-content]")
      ?.focus({ preventScroll: true });
  }, [replySelection, checkingVersion, openFromDrafts]);

  useEffect(() => {
    if (!shortcutTargetId) return;

    const targetId = shortcutTargetId;

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.code !== "KeyU" ||
        !event.altKey ||
        !(event.metaKey || event.ctrlKey)
      ) {
        return;
      }

      event.preventDefault();
      openOriginal(targetId);
    };

    window.addEventListener("keydown", onKeyDown);

    return () => window.removeEventListener("keydown", onKeyDown);
  }, [shortcutTargetId]);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const placeholders = useDelayedPending(loading);

  if (loading || placeholders) {
    return (
      <ConversationLoadingSkeleton
        summary={summary}
        mailbox={mailbox}
        placeholders={placeholders}
      />
    );
  }

  if (error) {
    return (
      <section className="grid min-h-80 place-items-center px-6 py-16 text-center">
        <div className="animate-fade-in">
          <span className="bg-destructive/10 text-destructive mx-auto grid size-10 place-items-center rounded-lg">
            <CircleAlert className="size-5" strokeWidth={1.75} />
          </span>
          <p className="mt-3.5 text-[14px] font-semibold">
            Could not load this conversation
          </p>
          <p className="text-muted-foreground mx-auto mt-1 max-w-sm text-[13px] leading-5">
            {error}
          </p>
          <Button
            className="mt-4"
            variant="outline"
            size="sm"
            onClick={onRetry}
          >
            <RotateCw /> Retry
          </Button>
        </div>
      </section>
    );
  }

  const latest = messages.at(-1);

  if (!latest) return null;
  const { conversationId } = latest;
  const conversationSubject = baseSubject(latest.subject) || "(no subject)";

  const selectedParent = replyParent(replySelection?.parentId);

  const selectedMode =
    selectedParent && replySelection ? replySelection.mode : null;

  // Reply from the end of the thread answers the latest incoming message when there is one.
  const replyCandidates = [...messages]
    .reverse()
    .filter((message) => message.replyPlan.actions.length > 0);

  const replyTarget =
    replyCandidates.find((message) => message.direction === "incoming") ??
    replyCandidates[0];

  /**
   * Opens the reply box on `next`. Replying to another message than the
   * draft here would replace the draft, so that asks first.
   */
  async function startReply(next: ReplySelection) {
    const open = replySelection ? reply.current : null;
    const replacing = replySelection?.parentId !== next.parentId;

    // A draft here whose message is not shown (an older page) has no box.
    const hidden =
      !open && replyDraft && replyDraft.sourceEmailId !== next.parentId
        ? replyDraft
        : null;

    if (replacing && (open?.hasContent() || hidden)) {
      if (
        !(await confirm({
          title: "Discard your draft reply?",
          description:
            "This conversation has one reply draft. Replying to another message deletes the one you started.",
          action: "Discard draft",
          destructive: true,
        }))
      ) {
        return;
      }

      try {
        if (open) await open.discard();
        else if (hidden && mailbox) {
          await discardDraft(mailbox.id, hidden.id, hidden.version);
        }
      } catch (discardError) {
        toast.error(
          discardError instanceof Error
            ? discardError.message
            : "Could not discard the draft"
        );

        return;
      }
    }

    setSentBoxHeight(null);
    setReplySelection(
      replacing ? next : { ...next, draftId: replySelection?.draftId }
    );
  }

  function handleSent(result: SentReply) {
    // A detached reply starts its own conversation, and a reply from mail kept
    // out of its conversation as spam takes it back there: either way the
    // open one is not where the reply is (it may be gone).
    if (result.detached || result.conversationId !== conversationId) {
      setReplySelection(null);
      onOpenConversation(result.conversationId);

      return;
    }

    // Here, the box stays until the reply shows in its place
    // (`sentReplyId`), so nothing above it moves; focus goes to Reply.
    setSentReplyId(result.messageId);
    setSentBoxHeight(replyRegion.current?.offsetHeight ?? null);
    restoreFocus(() => replyRegion.current?.querySelector("button"));
  }

  async function resend(message: MessageDetail) {
    if (!mailbox) return;

    if (
      message.transportState === "unconfirmed" &&
      !(await confirm({
        title: "Send this message again?",
        description:
          "The first attempt was never confirmed, so it may already have been delivered. Sending again can deliver a duplicate.",
        action: "Send again",
      }))
    ) {
      return;
    }

    resendMessage.mutate(
      { id: message.id, mailboxId: mailbox.id },
      {
        onSuccess: (result) => notifyOutboundResult(result, "message"),
        onError: (failure) => toast.error(failure.message),
      }
    );
  }

  async function markUnread(messageId: string) {
    if (!mailbox) return;

    try {
      await setMessageRead.mutateAsync({
        id: messageId,
        mailboxId: mailbox.id,
        conversationId,
        isRead: false,
      });
    } catch (failure) {
      toast.error(
        failure instanceof Error ? failure.message : "Could not mark as unread"
      );
    }
  }

  async function markViewed(messageId: string) {
    if (!mailbox) return;
    await setMessageRead.mutateAsync({
      id: messageId,
      mailboxId: mailbox.id,
      conversationId,
      isRead: true,
    });
  }

  function replyToMessage(message: MessageDetail, action: ReplyAction) {
    void startReply({ parentId: message.id, mode: action.mode });
  }

  const canSend = Boolean(mailbox?.canSend);

  const send: MessageHandlers["send"] = canSend
    ? { reply: replyToMessage, forward: onForward, resend }
    : undefined;

  const earlierButton = hasOlderMessages ? (
    <div className="border-border flex justify-center border-b py-2">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="text-muted-foreground"
        disabled={loadingOlder}
        onClick={onLoadOlder}
      >
        {loadingOlder ? (
          <LoaderCircle className="animate-spin" />
        ) : (
          <ChevronUp />
        )}
        {olderMessagesError
          ? "Retry earlier messages"
          : "Load earlier messages"}
      </Button>
    </div>
  ) : null;

  return (
    <article className="group/conversation mx-auto w-full max-w-[60rem] pb-10">
      {confirmDialog}
      <ConversationHeading
        subject={conversationSubject}
        messageCount={messageCount}
      />

      <div className="border-border border-y">
        {!pinnedId && earlierButton}

        {messages.map((message, index) => {
          const previous =
            messages[index - 1]?.id === pinnedId
              ? undefined
              : messages[index - 1];

          const target =
            message.id === matchId
              ? matchQuoted
                ? "quote"
                : "message"
              : undefined;

          const audience = previous ? audienceChange(previous, message) : null;

          return (
            <div key={message.id} className="contents">
              {audience && <AudienceChange text={audience} />}
              <ConversationMessage
                key={target ?? "normal"}
                message={message}
                mailbox={mailbox}
                searchTarget={target}
                defaultExpanded={
                  message.id === matchId ||
                  message === latest ||
                  !message.isRead
                }
                collapsible={messages.length > 1}
                showViewedBy={mailbox?.kind === "shared"}
                resendPending={
                  resendMessage.isPending &&
                  resendMessage.variables?.id === message.id
                }
                handlers={{
                  onViewed: () => markViewed(message.id),
                  send,
                  onShowOriginal: canShowOriginal(message)
                    ? () => void setOriginalMessageId(message.id)
                    : undefined,
                  originalUrl:
                    mailbox && message.hasOriginal
                      ? originalSourceUrl(mailbox.id, message.id)
                      : undefined,
                  onMarkUnread:
                    mailbox &&
                    message.direction === "incoming" &&
                    message.isRead
                      ? () => void markUnread(message.id)
                      : undefined,
                  sender:
                    message.direction === "incoming" && senderActions && mailbox
                      ? senderHandlers(
                          message,
                          senderActions,
                          reportable,
                          mailbox.canOrganize
                        )
                      : undefined,
                }}
              />
              {message.id === pinnedId && earlierButton}
            </div>
          );
        })}
      </div>

      <div
        // The reply box and the buttons in its place are blocks of their
        // own: one replaces the other, nothing on screen moves.
        key={selectedParent && selectedMode ? "reply" : "actions"}
        ref={replyRegion}
        inert={Boolean(sentReplyId) || checkingVersion !== null}
        style={
          sentBoxHeight === null ? undefined : { minHeight: sentBoxHeight }
        }
        className={cn(
          "scroll-mb-4 px-4 pt-4 sm:px-6",
          // The reply buttons show once the bodies above are laid out,
          // rather than under their placeholders and then pushed down.
          !(selectedParent && selectedMode) &&
            "group-has-[[data-body-placeholder]]/conversation:invisible"
        )}
      >
        {canSend && selectedParent && selectedMode ? (
          <ConversationReply
            key={
              reopenedDraftId
                ? `${reopenedDraftId}:${editorRevision}`
                : selectedParent.id
            }
            ref={reply}
            mailbox={mailbox}
            parent={selectedParent}
            mode={selectedMode}
            onModeChange={(mode) =>
              setReplySelection({
                parentId: selectedParent.id,
                mode,
                draftId: replySelection?.draftId,
              })
            }
            onCancel={() => setReplySelection(null)}
            onSent={handleSent}
            draft={
              replyDraft && replyDraft.id === reopenedDraftId
                ? replyDraft
                : undefined
            }
          />
        ) : canSend ? (
          <div className="flex flex-wrap items-center gap-2">
            {replyTarget?.replyPlan.actions.map((action) => (
              <Button
                key={action.mode}
                type="button"
                variant="outline"
                size="sm"
                onClick={() => replyToMessage(replyTarget, action)}
              >
                <ReplyActionIcon mode={action.mode} />
                {actionButtonLabel(action)}
              </Button>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onForward(latest)}
            >
              <Forward /> Forward
            </Button>
          </div>
        ) : null}
      </div>
      {mailbox && (
        <OriginalMessageSheet
          mailboxId={mailbox.id}
          message={
            messages.find((message) => message.id === originalMessageId) ?? null
          }
          onClose={() => void setOriginalMessageId(null)}
        />
      )}
    </article>
  );
}

function senderHandlers(
  message: MessageDetail,
  actions: SenderActions,
  reportable: boolean,
  canOrganize: boolean
) {
  return {
    onUnsubscribe: canUnsubscribe(message)
      ? () => actions.open("unsubscribe", message)
      : undefined,
    onBlock: canOrganize ? () => actions.open("block", message) : undefined,
    onFilter: canOrganize ? () => actions.open("filter", message) : undefined,
    onUnblock: canOrganize ? () => actions.unblockSender(message) : undefined,
    onReportSpam: reportable ? () => actions.reportSpam(message) : undefined,
    onTrust:
      !canOrganize || message.sender?.trustedAt
        ? undefined
        : () => actions.trustSender(message),
  };
}

function AudienceChange({ text }: { text: string }) {
  return (
    <div className="border-border text-muted-foreground flex items-center gap-3 border-t px-4 py-2 text-[11px] sm:px-6">
      <span className="bg-border h-px flex-1" />
      <span className="font-medium">{text}</span>
      <span className="bg-border h-px flex-1" />
    </div>
  );
}

function audienceChange(previous: MessageDetail, current: MessageDetail) {
  const before = new Set(previous.replyPlan.participants);
  const after = new Set(current.replyPlan.participants);

  if (
    before.size === after.size &&
    [...before].every((participant) => after.has(participant))
  ) {
    return null;
  }

  const added = current.replyPlan.participants.filter(
    (value) => !before.has(value)
  );

  const removed = previous.replyPlan.participants.filter(
    (value) => !after.has(value)
  );

  if (added.length && !removed.length) return `${added.join(", ")} joined`;

  if (removed.length && !added.length) return `${removed.join(", ")} left`;

  return "Recipients changed";
}
