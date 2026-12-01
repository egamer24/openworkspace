import { Button, cn } from "@open-workspace/core/ui";
import { ChevronDown, Ellipsis, Eye, Paperclip, RotateCw } from "lucide-react";
import { Suspense, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";

import { DeliveryIndicator } from "./delivery-indicator";
import { MessageBody } from "./email-html-body";
import { canRetry, MessageActions } from "./message-actions";
import type { MessageHandlers } from "./message-actions";
import { MessageAttachments } from "./message-attachments";
import { useMessageBody } from "./message-body";
import {
  compactDate,
  fullDate,
  isOwnAddress,
  listFormat,
  recipientSummary,
  senderName,
  shortDate,
} from "./message-format";
import { MessageDetails, SenderLine } from "./message-header";
import { TranslationBar, useMessageTranslation } from "./message-translation";
import { attachmentContent, messageCards } from "./module-extensions";
import { PlainMessageText } from "./plain-message-text";
import {
  SenderAvatar,
  SenderSecurityBanner,
  SenderStatusNotice,
  SubscriptionAction,
} from "./sender-security";
import type { Mailbox, MessageDetail } from "./types";
import { useVisibleMessageRead } from "./use-visible-message-read";

/**
 * One message in the conversation stack: a one-line summary while collapsed,
 * a full header, body, attachments and actions while expanded.
 */
export function ConversationMessage({
  message,
  mailbox,
  defaultExpanded,
  searchTarget,
  collapsible,
  showViewedBy,
  resendPending,
  handlers,
}: {
  message: MessageDetail;
  mailbox?: Mailbox;
  defaultExpanded: boolean;
  searchTarget?: "message" | "quote";
  collapsible: boolean;
  showViewedBy: boolean;
  resendPending: boolean;
  handlers: MessageHandlers;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  // Expanded by a click, it fades in; reading it doesn't.
  const [clicked, setClicked] = useState(false);
  const shown = expanded || !collapsible;
  const outgoing = message.direction === "outgoing";

  const visibilityRef = useVisibleMessageRead({
    enabled: !outgoing || showViewedBy,
    read: message.isRead,
    messageId: message.id,
    onVisible: handlers.onViewed,
  });

  useLayoutEffect(() => {
    if (!searchTarget) return;
    const section = visibilityRef.current;

    const quote =
      searchTarget === "quote" && section?.querySelector("[data-search-quote]");

    (quote || section)?.scrollIntoView({ block: "start" });
  }, [searchTarget, visibilityRef]);

  return (
    <section
      ref={visibilityRef}
      data-message-id={message.id}
      data-expanded={shown || undefined}
      className={messageSectionClassName}
    >
      {outgoing && <OutgoingMark />}
      {shown ? (
        <ExpandedMessage
          message={message}
          mailbox={mailbox}
          showViewedBy={showViewedBy}
          expandQuote={searchTarget === "quote"}
          resendPending={resendPending}
          handlers={handlers}
          // Opened by a click, it fades in; as the conversation opens, it
          // takes the loading header's place without a blink.
          fadeIn={clicked}
          onCollapse={collapsible ? () => setExpanded(false) : undefined}
        />
      ) : (
        <CollapsedMessage
          message={message}
          mailbox={mailbox}
          onExpand={() => {
            setExpanded(true);
            setClicked(true);
          }}
        />
      )}
    </section>
  );
}

/** The conversation's subject over its messages, shared with the loading conversation. */
export function ConversationHeading({
  subject,
  messageCount,
}: {
  subject: string;
  messageCount: number;
}) {
  return (
    <header className="px-4 pt-5 pb-4 sm:px-6 sm:pt-6">
      <h1 className="text-[1.3125rem] leading-[1.3] font-semibold tracking-[-0.018em] text-balance [overflow-wrap:anywhere]">
        {subject}
      </h1>
      {messageCount > 1 && (
        <p className="text-muted-foreground mt-1 text-xs">
          {messageCount} messages
        </p>
      )}
    </header>
  );
}

/** A message's place in the stack, shared with the loading conversation. */
export const messageSectionClassName =
  "group/message border-border relative border-t first:border-t-0";

/** The body column under an expanded message's header. */
export const messageBodyColumnClassName = "mt-4 min-w-0 @lg/reader:pl-12";

/** The recipients line: a button that opens the details, or text while loading. */
export const recipientsLineClassName =
  "text-muted-foreground -mt-0.5 flex max-w-full min-w-0 items-center gap-1 rounded-sm text-left text-xs";

/** Marks a message the mailbox sent. */
export function OutgoingMark() {
  return (
    <span
      aria-hidden="true"
      className="bg-primary/55 absolute inset-y-0 left-0 w-0.5"
    />
  );
}

/**
 * An expanded message's frame: the avatar, the sender line with the date
 * and actions, the recipients, then what follows. The loading conversation
 * fills the same frame from the list's row, so nothing moves when the
 * message arrives.
 */
export function ExpandedMessageFrame({
  avatar,
  sender,
  date,
  actions,
  recipients,
  fadeIn = false,
  children,
}: {
  avatar: ReactNode;
  sender: ReactNode;
  date: ReactNode;
  actions: ReactNode;
  recipients: ReactNode;
  fadeIn?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={cn("px-4 pt-4 pb-5 sm:px-6", fadeIn && "animate-fade-in")}>
      <header className="flex items-start gap-3">
        {avatar}
        <div className="min-w-0 flex-1">
          <div className="flex min-h-7 items-center gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              {sender}
            </div>
            <span className="text-muted-foreground flex shrink-0 items-center gap-2.5 text-xs">
              {date}
            </span>
            {actions}
          </div>
          {recipients}
        </div>
      </header>
      {children}
    </div>
  );
}

/** The sender's avatar in an expanded message's header. */
export function HeaderAvatar({
  sender,
  logoUrl,
}: {
  sender: string;
  logoUrl: string | null;
}) {
  return (
    <SenderAvatar
      name={sender}
      logoUrl={logoUrl}
      className="mt-0.5 size-9 rounded-full text-[12px]"
    />
  );
}

/** The message's time in its header. */
export function HeaderDate({ value }: { value: string }) {
  return (
    <time
      dateTime={new Date(value).toISOString()}
      title={fullDate(value)}
      className="tabular-nums"
    >
      {shortDate(value)}
    </time>
  );
}

function CollapsedMessage({
  message,
  mailbox,
  onExpand,
}: {
  message: MessageDetail;
  mailbox?: Mailbox;
  onExpand: () => void;
}) {
  const sender = senderName(message);
  const own = isOwnAddress(message.fromAddress, mailbox);

  return (
    <button
      type="button"
      aria-expanded="false"
      aria-label={`Show message from ${sender}, ${shortDate(message.timelineAt)}`}
      onClick={onExpand}
      className="focus-visible:ring-ring flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors outline-none hover:bg-(--row-hover) focus-visible:bg-(--row-hover) focus-visible:ring-2 focus-visible:ring-inset sm:px-6"
    >
      <SenderAvatar
        name={sender}
        logoUrl={message.senderLogoUrl}
        className="size-7 rounded-full text-[10.5px]"
      />
      <span className="flex max-w-[45%] shrink-0 items-baseline gap-1.5 truncate">
        <span className="truncate text-[13px] font-semibold">{sender}</span>
        {own && (
          <span className="text-muted-foreground text-[11px] font-medium">
            You
          </span>
        )}
      </span>
      <span className="text-muted-foreground min-w-0 flex-1 truncate text-[13px]">
        {message.preview || message.bodyText || "No text body"}
      </span>
      {message.attachments.length > 0 && (
        <Paperclip
          aria-label="Has attachments"
          className="text-muted-foreground size-3.5 shrink-0"
        />
      )}
      <time
        dateTime={new Date(message.timelineAt).toISOString()}
        className="text-muted-foreground shrink-0 text-xs tabular-nums"
      >
        {compactDate(message.timelineAt)}
      </time>
    </button>
  );
}

function ExpandedMessage({
  message,
  mailbox,
  showViewedBy,
  resendPending,
  handlers,
  fadeIn,
  expandQuote,
  onCollapse,
}: {
  message: MessageDetail;
  mailbox?: Mailbox;
  showViewedBy: boolean;
  resendPending: boolean;
  handlers: MessageHandlers;
  fadeIn: boolean;
  expandQuote: boolean;
  onCollapse?: () => void;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [quoteOpen, setQuoteOpen] = useState(expandQuote);
  const { body, ready, quoteInBody } = useMessageBody(mailbox?.id, message);
  const translation = useMessageTranslation(message, body, ready, mailbox?.id);
  const sender = senderName(message);
  const own = isOwnAddress(message.fromAddress, mailbox);
  const outgoing = message.direction === "outgoing";

  const viewedBy = showViewedBy
    ? message.viewedBy.map((viewer) => viewer.name)
    : [];

  return (
    <ExpandedMessageFrame
      fadeIn={fadeIn}
      avatar={<HeaderAvatar sender={sender} logoUrl={message.senderLogoUrl} />}
      sender={
        <>
          <SenderLine
            message={message}
            sender={sender}
            own={own}
            onCollapse={onCollapse}
          />
          <SubscriptionAction
            message={message}
            onUnsubscribe={handlers.sender?.onUnsubscribe}
          />
        </>
      }
      date={
        <>
          {outgoing && <DeliveryIndicator message={message} />}
          <HeaderDate value={message.timelineAt} />
        </>
      }
      actions={
        <MessageActions
          message={message}
          mailboxId={mailbox?.id}
          translation={translation}
          resendPending={resendPending}
          handlers={handlers}
        />
      }
      recipients={
        <button
          type="button"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
          className={cn(
            recipientsLineClassName,
            "hover:text-foreground focus-visible:ring-ring outline-none focus-visible:ring-2"
          )}
        >
          <span className="truncate">{recipientSummary(message, mailbox)}</span>
          <ChevronDown
            className={cn(
              "size-3 shrink-0 transition-transform",
              detailsOpen && "rotate-180"
            )}
          />
          <span className="sr-only">
            {detailsOpen ? "Hide message details" : "Show message details"}
          </span>
        </button>
      }
    >
      {detailsOpen && (
        <MessageDetails
          message={message}
          onShowOriginal={handlers.onShowOriginal}
        />
      )}

      <SenderStatusNotice
        message={message}
        onUnblock={handlers.sender?.onUnblock}
      />
      <SenderSecurityBanner
        message={message}
        onShowOriginal={handlers.onShowOriginal}
        onTrust={handlers.sender?.onTrust}
      />

      {canRetry(message) && (
        <RetryNotice
          message={message}
          pending={resendPending}
          onResend={handlers.send?.resend}
        />
      )}

      <div className={messageBodyColumnClassName}>
        {mailbox ? (
          <MessageCards
            mailboxId={mailbox.id}
            messageId={message.id}
            attachments={message.attachments}
          />
        ) : null}
        <TranslationBar translation={translation} />
        <MessageBody
          subject={message.subject}
          body={translation.body}
          ready={ready}
          hideQuote={quoteInBody && !quoteOpen}
          focusQuote={quoteInBody && expandQuote && quoteOpen}
        />
        {message.quotedText && (
          <QuotedText
            text={quoteInBody ? null : message.quotedText}
            open={quoteOpen}
            onToggle={() => setQuoteOpen(!quoteOpen)}
            searchTarget={expandQuote}
          />
        )}
        <MessageAttachments
          messageId={message.id}
          mailboxId={mailbox?.id}
          attachments={message.attachments}
        />
        {viewedBy.length > 0 && (
          <p className="text-muted-foreground mt-4 flex items-center gap-1.5 text-xs">
            <Eye className="size-3.5" />
            <span>Viewed by {listFormat(viewedBy)}</span>
          </p>
        )}
      </div>
    </ExpandedMessageFrame>
  );
}

/** Other modules' cards for the message's parts (`email.messageCards`). */
function MessageCards({
  mailboxId,
  messageId,
  attachments,
}: {
  mailboxId: string;
  messageId: string;
  attachments: MessageDetail["attachments"];
}) {
  return messageCards(attachments).map(({ card, part }) => (
    <Suspense key={card.id} fallback={null}>
      <div className="mb-4">
        <card.Component
          mailboxId={mailboxId}
          messageId={messageId}
          part={{
            contentType: part.contentType,
            filename: part.filename,
            content: () => attachmentContent(mailboxId, messageId, part.id),
          }}
        />
      </div>
    </Suspense>
  ));
}

function RetryNotice({
  message,
  pending,
  onResend,
}: {
  message: MessageDetail;
  pending: boolean;
  onResend?: (message: MessageDetail) => void;
}) {
  const failed = message.transportState === "failed";

  return (
    <div
      className={cn(
        "mt-3 flex items-center gap-3 rounded-md px-3 py-2 text-xs @lg/reader:ml-12",
        failed
          ? "bg-destructive/8 text-destructive"
          : "bg-warning/12 text-amber-800 dark:text-amber-300"
      )}
    >
      <span className="min-w-0 flex-1">
        {failed
          ? message.transportError || "This message could not be sent."
          : "Submission was not confirmed. Sending again may deliver a duplicate."}
      </span>
      {onResend && (
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={pending}
          onClick={() => onResend(message)}
        >
          <RotateCw className={cn(pending && "animate-spin")} />
          {failed ? "Retry" : "Send again"}
        </Button>
      )}
    </div>
  );
}

function QuotedText({
  text,
  open,
  onToggle,
  searchTarget,
}: {
  text: string | null;
  open: boolean;
  onToggle: () => void;
  searchTarget: boolean;
}) {
  return (
    <div className="mt-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="bg-muted text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex h-5 items-center gap-1 rounded-full px-2 text-[11px] font-medium transition-colors outline-none focus-visible:ring-2"
      >
        <Ellipsis className="size-3.5" />
        {open ? "Hide quoted text" : "Show quoted text"}
      </button>
      {open && text && (
        <blockquote
          data-search-quote={searchTarget || undefined}
          className="border-border text-muted-foreground mt-2 max-h-80 max-w-[72ch] overflow-auto border-l-2 pl-3 text-[13px] leading-[1.6] whitespace-pre-wrap"
        >
          <PlainMessageText text={text} />
        </blockquote>
      )}
    </div>
  );
}
