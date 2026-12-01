import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  TooltipProvider,
  cn,
} from "@open-workspace/core/ui";
import {
  Archive,
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  FolderInput,
  Inbox,
  Mail,
  MailOpen,
  OctagonAlert,
  ShieldBan,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { ReactNode } from "react";

import { DRAFTS_FOLDER_ID } from "../../shared/folder-order";
import {
  actionFolder,
  conversationActionsIn,
} from "./conversation-actions-model";
import { ConversationView } from "./conversation-view";
import { folderShowsUnreadCount, orderedFolders } from "./mail-folders";
import { TranslationEnabled } from "./message-body";
import {
  MessagePanelToggles,
  OpenMessagePanel,
  panelMessage,
  useMessagePanels,
} from "./message-panels";
import type { MessagePanels } from "./message-panels";
import { useSenderActions } from "./sender-actions";
import type { SenderActions } from "./sender-actions";
import { ToolbarTooltip } from "./toolbar-tooltip";
import type { MessageDetail } from "./types";
import type { MailController } from "./use-mail-controller";
import { useSenderIntel } from "./use-mail-data";

function CommandButton({
  label,
  shortLabel,
  reserveLabel,
  icon,
  disabled,
  destructive = false,
  onClick,
}: {
  label: string;
  shortLabel: string;
  /** A label it changes to (Mark read, Mark unread): the button keeps the wider one's width. */
  reserveLabel?: string;
  icon: ReactNode;
  disabled?: boolean;
  destructive?: boolean;
  onClick: () => void;
}) {
  return (
    <ToolbarTooltip label={label} side="bottom">
      <Button
        variant="ghost"
        size="sm"
        aria-label={label}
        disabled={disabled}
        onClick={onClick}
        className={cn(
          "text-foreground/80 h-8 gap-1.5 px-2 text-[13px] font-medium",
          destructive && "hover:bg-destructive/10 hover:text-destructive"
        )}
      >
        {icon}
        {reserveLabel ? (
          <span className="hidden text-left @lg/reader:inline-grid">
            <span className="[grid-area:1/1]">{shortLabel}</span>
            <span aria-hidden="true" className="invisible [grid-area:1/1]">
              {reserveLabel}
            </span>
          </span>
        ) : (
          <span className="hidden @lg/reader:inline">{shortLabel}</span>
        )}
      </Button>
    </ToolbarTooltip>
  );
}

function MoveMenu({ mail }: { mail: MailController }) {
  const { openConversationFolder: folder, folders, conversation } = mail;

  // Where the conversation can move: Inbox (id null) and custom folders.
  const targets: { id: string | null; name: string }[] = [
    ...(folder === "inbox" ? [] : [{ id: null, name: "Inbox" }]),
    ...orderedFolders(folders ?? []).flatMap((item) =>
      item.kind === "custom" && item.id !== folder
        ? [{ id: item.id, name: item.name }]
        : []
    ),
  ];

  const disabled = !conversation?.hasIncoming || !targets.length;

  return (
    <DropdownMenu>
      <ToolbarTooltip label="Move to folder" side="bottom">
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label="Move to folder"
              disabled={disabled}
              className="text-foreground/80 h-8 gap-1.5 px-2 text-[13px] font-medium"
            />
          }
        >
          <FolderInput />
          <span className="hidden @lg/reader:inline">Move</span>
          <ChevronDown className="size-3 opacity-60" />
        </DropdownMenuTrigger>
      </ToolbarTooltip>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Move to</DropdownMenuLabel>
          {targets.map((target) => (
            <DropdownMenuItem
              key={target.id ?? "inbox"}
              onClick={() => mail.moveToFolder(target)}
            >
              {target.id ? <FolderInput /> : <Inbox />}
              {target.name}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function latestIncoming(messages: MessageDetail[]) {
  return [...messages]
    .reverse()
    .find((message) => message.direction === "incoming");
}

/** Less frequent actions, mirroring what the list's selection toolbar offers. */
function MoreMenu({
  mail,
  messages,
  actions,
}: {
  mail: MailController;
  messages: MessageDetail[];
  actions: SenderActions;
}) {
  const message = latestIncoming(messages);
  const reportable = mail.canReport;

  const block = message?.sender?.block;
  const canChangeBlock = mail.mailbox?.canOrganize && !block?.workspace;

  if (!message || (!reportable && !canChangeBlock)) return null;

  return (
    <DropdownMenu>
      <ToolbarTooltip label="More actions" side="bottom">
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="More conversation actions"
              className="text-foreground/80"
            />
          }
        >
          <Ellipsis />
        </DropdownMenuTrigger>
      </ToolbarTooltip>
      <DropdownMenuContent align="start" className="w-60">
        {reportable && (
          <DropdownMenuGroup>
            <DropdownMenuItem onClick={mail.reportSpam}>
              <OctagonAlert /> Report spam
            </DropdownMenuItem>
          </DropdownMenuGroup>
        )}
        {reportable && canChangeBlock && <DropdownMenuSeparator />}
        {canChangeBlock &&
          (block ? (
            <DropdownMenuItem onClick={() => actions.unblockSender(message)}>
              <ShieldCheck />{" "}
              <span className="truncate">Unblock “{block.pattern}”</span>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={() => actions.open("block", message)}>
              <ShieldBan />{" "}
              <span className="truncate">
                Block “{message.fromName || message.fromAddress}”
              </span>
            </DropdownMenuItem>
          ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function DeleteForeverButton({ onDelete }: { onDelete: () => void }) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <CommandButton
        label="Delete conversation permanently"
        shortLabel="Delete forever"
        icon={<Trash2 />}
        destructive
        onClick={() => setOpen(true)}
      />
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This conversation and all its attachments will be deleted for
              everyone. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              type="button"
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onDelete();
              }}
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

function CommandBar({
  mail,
  messages,
  actions,
  panels,
}: {
  mail: MailController;
  messages: MessageDetail[];
  actions: SenderActions;
  panels: MessagePanels;
}) {
  const { conversations, conversationId, conversation } = mail;
  const pending = !conversation;

  // Until the conversation is read, the list's row places it: opened from
  // the folder it is in, that folder's moves (Archive, Delete) apply. A
  // Drafts row is a draft, whose conversation may be anywhere.
  const placed =
    Boolean(conversation) ||
    (mail.folder !== DRAFTS_FOLDER_ID &&
      !mail.listStale &&
      conversations.some((item) => item.conversationId === conversationId));

  const movePending = !placed;

  const offered = conversationActionsIn(
    actionFolder(mail.openConversationFolder)
  );

  const { index, previous, next, atLoadedEnd } = mail.position;
  const { hasNextPage, isFetchingNextPage } = mail.conversationsQuery;
  const nextUnloaded = atLoadedEnd && hasNextPage;

  return (
    <TooltipProvider delay={300}>
      <div
        role="toolbar"
        aria-label="Conversation actions"
        className="border-border bg-surface flex h-12 shrink-0 items-center gap-0.5 border-b px-1.5 sm:px-2.5"
      >
        <Button
          variant="ghost"
          size="icon-sm"
          className="mr-1 lg:hidden"
          aria-label="Back to list"
          onClick={mail.closeConversation}
        >
          <ArrowLeft />
        </Button>
        {offered.archive ? (
          <CommandButton
            label="Archive conversation"
            shortLabel="Archive"
            icon={<Archive />}
            disabled={movePending}
            onClick={mail.archive}
          />
        ) : (
          <CommandButton
            label={
              offered.notSpam ? "Mark as not spam" : "Restore conversation"
            }
            shortLabel={offered.notSpam ? "Not spam" : "Restore"}
            icon={<Inbox />}
            disabled={movePending}
            onClick={offered.notSpam ? mail.notSpam : mail.restore}
          />
        )}
        {offered.deleteForever ? (
          mail.deletePermanently ? (
            <DeleteForeverButton onDelete={mail.deletePermanently} />
          ) : null
        ) : (
          <CommandButton
            label="Move conversation to trash"
            shortLabel="Delete"
            icon={<Trash2 />}
            destructive
            disabled={movePending}
            onClick={mail.trash}
          />
        )}
        <span aria-hidden="true" className="bg-border mx-1 h-4.5 w-px" />
        {mail.markRead ? (
          <CommandButton
            label="Mark conversation as read"
            shortLabel="Mark read"
            reserveLabel="Mark unread"
            icon={<MailOpen />}
            disabled={pending}
            onClick={mail.markRead}
          />
        ) : mail.markUnread ? (
          <CommandButton
            label="Mark conversation as unread"
            shortLabel="Mark unread"
            reserveLabel="Mark read"
            icon={<Mail />}
            disabled={pending}
            onClick={mail.markUnread}
          />
        ) : null}
        <MoveMenu mail={mail} />
        <MoreMenu mail={mail} messages={messages} actions={actions} />

        <div className="ml-auto flex items-center gap-0.5 pl-2">
          <MessagePanelToggles panels={panels} disabled={!messages.length} />
          {index !== -1 && (
            <span className="text-muted-foreground mr-1.5 hidden text-xs whitespace-nowrap tabular-nums @2xl/reader:inline">
              {index + 1} of {mail.displayedConversationCount}
            </span>
          )}
          <ToolbarTooltip label="Previous conversation" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7"
              aria-label="Previous conversation"
              disabled={!previous}
              onClick={() =>
                previous &&
                mail.openConversation(previous.conversationId, "replace")
              }
            >
              <ChevronUp />
            </Button>
          </ToolbarTooltip>
          <ToolbarTooltip label="Next conversation" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7"
              aria-label="Next conversation"
              disabled={nextUnloaded ? isFetchingNextPage : !next}
              onClick={() => {
                if (next) mail.openConversation(next.conversationId, "replace");
                else if (nextUnloaded) mail.openNextAfterLoading();
              }}
            >
              <ChevronDown />
            </Button>
          </ToolbarTooltip>
          <span
            aria-hidden="true"
            className="bg-border mx-1 hidden h-4.5 w-px lg:block"
          />
          <ToolbarTooltip label="Close reading pane" side="bottom">
            <Button
              variant="ghost"
              size="icon-sm"
              className="hidden size-7 lg:inline-flex"
              aria-label="Close reading pane"
              onClick={mail.closeConversation}
            >
              <X />
            </Button>
          </ToolbarTooltip>
        </div>
      </div>
    </TooltipProvider>
  );
}

function ReaderPlaceholder({ mail }: { mail: MailController }) {
  const unread = folderShowsUnreadCount(mail.activeFolder)
    ? (mail.activeFolder?.unreadCount ?? 0)
    : 0;

  return (
    <div className="grid flex-1 place-items-center p-8 text-center">
      <div className="max-w-xs">
        <svg
          aria-hidden="true"
          viewBox="0 0 120 84"
          className="text-border mx-auto h-20"
          fill="none"
        >
          <rect
            x="8"
            y="10"
            width="104"
            height="66"
            rx="8"
            fill="var(--surface-sunken)"
            stroke="currentColor"
          />
          <path d="M8 26h104" stroke="currentColor" />
          <rect
            x="18"
            y="35"
            width="30"
            height="5"
            rx="2.5"
            fill="var(--primary)"
            opacity="0.55"
          />
          <rect
            x="18"
            y="46"
            width="78"
            height="4"
            rx="2"
            fill="currentColor"
          />
          <rect
            x="18"
            y="55"
            width="62"
            height="4"
            rx="2"
            fill="currentColor"
          />
          <rect
            x="18"
            y="64"
            width="40"
            height="4"
            rx="2"
            fill="currentColor"
          />
          <circle cx="18" cy="18" r="2.5" fill="currentColor" />
          <circle cx="26" cy="18" r="2.5" fill="currentColor" />
          <circle cx="34" cy="18" r="2.5" fill="currentColor" />
        </svg>
        <p className="mt-4 text-[14px] font-semibold">
          Select a conversation to read
        </p>
        <p className="text-muted-foreground mt-1 text-[13px] leading-5">
          {unread > 0
            ? `${unread} unread in ${mail.folderName}. Pick one from the list to open it here.`
            : "Messages open here, beside the list, so you can triage without losing your place."}
        </p>
      </div>
    </div>
  );
}

export function ReaderPane({ mail }: { mail: MailController }) {
  const {
    conversationId,
    conversationQuery,
    conversation,
    conversationMessages,
    mailbox,
  } = mail;

  const senderActions = useSenderActions({
    mailbox,
    onPlaces: mail.followOwnChange,
  });

  const messages = useSenderIntel(mailbox?.id, conversationMessages);
  const panels = useMessagePanels(Boolean(conversationId));
  const [reader, setReader] = useState<HTMLDivElement | null>(null);

  if (!conversationId) return <ReaderPlaceholder mail={mail} />;
  const pages = conversationQuery.data?.pages;

  return (
    <div
      ref={setReader}
      className="@container/reader flex min-h-0 flex-1 flex-col"
    >
      <CommandBar
        mail={mail}
        messages={messages}
        actions={senderActions}
        panels={panels}
      />
      <div className="flex min-h-0 flex-1">
        {/* One per conversation: it opens at the top, and its reply box and the draft it reopens are that conversation's. */}
        <div
          key={`${mailbox?.id ?? ""}:${conversationId}`}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto"
        >
          <TranslationEnabled value={conversation?.translationEnabled ?? false}>
            <ConversationView
              messages={messages}
              matchId={mail.matchId}
              matchQuoted={mail.matchQuoted}
              pinnedId={mail.pinnedId}
              openFromDrafts={mail.folder === DRAFTS_FOLDER_ID}
              refreshing={conversationQuery.isFetching}
              replyDraftSource={conversation?.replyDraftSource ?? null}
              replyDraft={
                mailbox?.canSend ? (conversation?.replyDraft ?? null) : null
              }
              messageCount={conversation?.messageCount ?? messages.length}
              hasOlderMessages={Boolean(pages?.at(-1)?.nextCursor)}
              loadingOlder={conversationQuery.isFetchingNextPage}
              olderMessagesError={conversationQuery.isFetchNextPageError}
              // The mailbox list confirms the URL's mailbox; until then a failed
              // request may just be a stale link about to be redirected.
              loading={
                !mailbox || (!pages?.length && conversationQuery.isPending)
              }
              error={
                pages?.length || !mailbox
                  ? undefined
                  : conversationQuery.error?.message
              }
              summary={mail.conversations.find(
                (item) => item.conversationId === conversationId
              )}
              mailbox={mailbox}
              onRetry={() => void conversationQuery.refetch()}
              onLoadOlder={() => void conversationQuery.fetchNextPage()}
              onForward={mail.openForward}
              onOpenConversation={(id) =>
                mail.openConversation(id, "replace", "sent")
              }
              senderActions={senderActions}
              reportable={mail.canReport}
            />
          </TranslationEnabled>
        </div>
        <OpenMessagePanel
          panels={panels}
          reader={reader}
          mailboxId={mailbox?.id}
          message={panelMessage(messages)}
        />
      </div>
      {senderActions.dialogs}
    </div>
  );
}
