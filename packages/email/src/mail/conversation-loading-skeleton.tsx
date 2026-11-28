import { Skeleton, cn } from "@open-workspace/core/ui";
import { ChevronDown } from "lucide-react";

import {
  ConversationHeading,
  ExpandedMessageFrame,
  HeaderAvatar,
  HeaderDate,
  OutgoingMark,
  messageBodyColumnClassName,
  messageSectionClassName,
  recipientsLineClassName,
} from "./conversation-message";
import { DeliveryIndicator } from "./delivery-indicator";
import { BodySkeleton } from "./email-html-body";
import { MESSAGE_PAGE_SIZE } from "./mail-queries";
import { isOwnAddress, recipientSummary, senderName } from "./message-format";
import { SenderLine } from "./message-header";
import type { ConversationSummary, Mailbox } from "./types";

/** A conversation's own row in the list, which shows its latest message. */
type ConversationRow = Extract<ConversationSummary, { draftId: null }>;

/** Holds the reply and More actions' place in a header that is loading. */
function ActionsPlaceholder() {
  return (
    <div aria-hidden="true" className="-mr-1.5 flex shrink-0 items-center">
      <span className="size-7" />
      <span className="size-7" />
    </div>
  );
}

/** An older message's one-line row, still loading. */
function CollapsedMessagePlaceholder() {
  return (
    <div aria-hidden="true" className={messageSectionClassName}>
      <div className="flex items-center gap-3 px-4 py-2.5 sm:px-6">
        <Skeleton className="size-7 shrink-0 rounded-full" />
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-3 flex-1" />
        <Skeleton className="h-3 w-12" />
      </div>
    </div>
  );
}

/** An expanded message whose sender is not known yet. */
function ExpandedMessagePlaceholder() {
  return (
    <div aria-hidden="true" className={messageSectionClassName}>
      <ExpandedMessageFrame
        avatar={<Skeleton className="mt-0.5 size-9 shrink-0 rounded-full" />}
        sender={<Skeleton className="h-3.5 w-40" />}
        date={<Skeleton className="h-3 w-12" />}
        actions={<ActionsPlaceholder />}
        recipients={
          <div className="-mt-0.5 flex h-4 items-center">
            <Skeleton className="h-3 w-56 max-w-full" />
          </div>
        }
      >
        <div className={messageBodyColumnClassName}>
          <BodySkeleton />
        </div>
      </ExpandedMessageFrame>
    </div>
  );
}

/**
 * The conversation while it loads, in the reader's own layout: the subject,
 * a place for each older message the first page shows, and the latest
 * message's header filled from the list's row. Its body is the placeholder
 * the message keeps until the body is laid out, so the header stays put as
 * the conversation arrives.
 */
export function ConversationLoadingSkeleton({
  summary,
  mailbox,
  placeholders,
}: {
  summary?: ConversationSummary;
  mailbox?: Mailbox;
  /**
   * Whether the placeholder bars show (see `useDelayedPending`); before,
   * only what the row tells is drawn, in place.
   */
  placeholders: boolean;
}) {
  // A Drafts folder row is the draft, not the conversation's latest message.
  const row = summary?.draftId === null ? summary : undefined;
  // The first page holds the latest messages. Older ones show collapsed,
  // unless unread; those are most often the latest ones.
  const older = row ? Math.min(row.messageCount, MESSAGE_PAGE_SIZE) - 1 : 1;

  const olderUnread = row
    ? Math.min(
        older,
        Math.max(row.unreadCount - (row.direction === "incoming" ? 1 : 0), 0)
      )
    : 0;

  return (
    <section
      aria-label="Loading conversation"
      aria-busy="true"
      className={cn(
        "mx-auto w-full max-w-[60rem] pb-10",
        !placeholders && "[&_[data-slot=skeleton]]:invisible"
      )}
    >
      {row ? (
        <ConversationHeading
          subject={row.subject}
          messageCount={row.messageCount}
        />
      ) : (
        <div className="px-4 pt-5 pb-4 sm:px-6 sm:pt-6">
          <Skeleton className="h-6 w-3/5 max-w-md" />
          <Skeleton className="mt-2.5 h-3 w-48" />
        </div>
      )}
      {/* Each in a box of its own, as the reader places its messages. */}
      <div className="border-border border-y *:contents">
        {Array.from({ length: older - olderUnread }, (_, index) => (
          <div key={`read-${index}`}>
            <CollapsedMessagePlaceholder />
          </div>
        ))}
        {Array.from({ length: olderUnread }, (_, index) => (
          <div key={`unread-${index}`}>
            <ExpandedMessagePlaceholder />
          </div>
        ))}
        <div>
          {row ? (
            <LatestMessagePlaceholder summary={row} mailbox={mailbox} />
          ) : (
            <ExpandedMessagePlaceholder />
          )}
        </div>
      </div>
    </section>
  );
}

function LatestMessagePlaceholder({
  summary,
  mailbox,
}: {
  summary: ConversationRow;
  mailbox?: Mailbox;
}) {
  const sender = senderName(summary);
  const outgoing = summary.direction === "outgoing";

  return (
    <div className={messageSectionClassName}>
      {outgoing && <OutgoingMark />}
      <ExpandedMessageFrame
        avatar={
          <HeaderAvatar sender={sender} logoUrl={summary.senderLogoUrl} />
        }
        sender={
          <SenderLine
            message={summary}
            sender={sender}
            own={isOwnAddress(summary.fromAddress, mailbox)}
          />
        }
        date={
          <>
            {outgoing && <DeliveryIndicator message={summary} />}
            <HeaderDate value={summary.timelineAt} />
          </>
        }
        actions={<ActionsPlaceholder />}
        recipients={
          <p className={recipientsLineClassName}>
            <span className="truncate">
              {recipientSummary(summary, mailbox)}
            </span>
            <ChevronDown className="size-3 shrink-0" />
          </p>
        }
      >
        <div className={messageBodyColumnClassName}>
          <BodySkeleton />
        </div>
      </ExpandedMessageFrame>
    </div>
  );
}
