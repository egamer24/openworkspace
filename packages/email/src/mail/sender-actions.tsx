import { Fragment, useState } from "react";
import { toast } from "sonner";

import type { ConversationPlace } from "../../shared/mail";
import { FilterMessagesDialog } from "./mailbox-rules";
import {
  BlockSenderDialog,
  senderLabel,
  UnsubscribeDialog,
} from "./sender-dialogs";
import type { Mailbox, MessageDetail } from "./types";
import {
  useReportMessage,
  useTrustSender,
  useUnblockSender,
  useUndoSpamDecision,
} from "./use-mail-safety";

type SenderDialogKind = "unsubscribe" | "block" | "filter";

/**
 * Sender-level actions (unsubscribe, block, filter, report, trust) and their
 * confirmation dialogs, shared by the message menus and the command bar.
 * Report spam here is a message's, from its menu; the bar reports or
 * clears the whole conversation as a selection does (`useConversationActions`).
 */
export function useSenderActions({
  mailbox,
  onPlaces,
}: {
  mailbox?: Mailbox;
  /** What an action did to conversations, for the view to follow (`followOwnChange`). */
  onPlaces: (places: readonly ConversationPlace[]) => void;
}) {
  const [dialog, setDialog] = useState<{
    kind: SenderDialogKind;
    message: MessageDetail;
    open: boolean;
    /** Counts the openings, so each starts a fresh dialog, its choices unset. */
    opening: number;
  } | null>(null);

  const report = useReportMessage();
  const undo = useUndoSpamDecision();
  const unblock = useUnblockSender();
  const trust = useTrustSender();

  function setOpen(open: boolean) {
    setDialog((current) => current && { ...current, open });
  }

  /** Report spam of one message, and its sender's others in the thread. */
  function reportSpam(message: MessageDetail) {
    if (!mailbox) return;
    const mailboxId = mailbox.id;
    report.mutate(
      { mailboxId, messageId: message.id },
      {
        onSuccess: ({ places, undoId }) => {
          if (undoId) {
            toast.success("Reported as spam", {
              duration: 8000,
              action: {
                label: "Undo",
                onClick: () => undo.mutate({ mailboxId, undoId }),
              },
            });
          } else {
            toast.warning("There was no mail to report here any more");
          }

          onPlaces(places);
        },
        onError: (error) => toast.error(error.message),
      }
    );
  }

  function unblockSender(message: MessageDetail) {
    const block = message.sender?.block;

    if (!mailbox || !block || block.workspace) return;
    unblock.mutate(
      { mailboxId: mailbox.id, pattern: block.pattern },
      {
        onSuccess: () => toast.success(`Unblocked ${block.pattern}`),
        onError: (error) => toast.error(error.message),
      }
    );
  }

  function trustSender(message: MessageDetail) {
    if (!mailbox) return;
    trust.mutate(
      { mailboxId: mailbox.id, address: message.fromAddress, trusted: true },
      {
        onSuccess: () =>
          toast.success(`${senderLabel(message)} marked as safe`),
        onError: (error) => toast.error(error.message),
      }
    );
  }

  const dialogs =
    dialog && mailbox ? (
      <Fragment key={dialog.opening}>
        {dialog.kind === "unsubscribe" && (
          <UnsubscribeDialog
            message={dialog.message}
            mailbox={mailbox}
            open={dialog.open}
            onOpenChange={setOpen}
          />
        )}
        {dialog.kind === "block" && (
          <BlockSenderDialog
            message={dialog.message}
            mailbox={mailbox}
            open={dialog.open}
            onOpenChange={setOpen}
            onMoved={onPlaces}
          />
        )}
        {dialog.kind === "filter" && (
          <FilterMessagesDialog
            mailboxId={mailbox.id}
            message={dialog.message}
            open={dialog.open}
            onOpenChange={setOpen}
          />
        )}
      </Fragment>
    ) : null;

  return {
    open: (kind: SenderDialogKind, message: MessageDetail) =>
      setDialog((current) => ({
        kind,
        message,
        open: true,
        opening: (current?.opening ?? 0) + 1,
      })),
    reportSpam,
    unblockSender,
    trustSender,
    pending: report.isPending || unblock.isPending || trust.isPending,
    dialogs,
  };
}

export type SenderActions = ReturnType<typeof useSenderActions>;

export function canUnsubscribe(message: MessageDetail) {
  const methods = message.security?.listUnsubscribe;

  return Boolean(
    message.direction === "incoming" && (methods?.httpsUrl || methods?.mailto)
  );
}
