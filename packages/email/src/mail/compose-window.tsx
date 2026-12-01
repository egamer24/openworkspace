import {
  Dialog,
  DialogPopup,
  DialogPortal,
  useConfirm,
} from "@open-workspace/core/ui";
import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";

import { forwardSubject } from "../../shared/mail";
import {
  ComposeWindowFooter,
  ComposeWindowHeader,
  ForwardedMessageNotice,
  MinimizedComposer,
} from "./compose-window-chrome";
import { ComposerAttachmentList } from "./composer-attachment-list";
import { ComposerEditor } from "./composer-editor";
import type { ComposerContent } from "./composer-editor";
import { sentBody } from "./composer-editor-document";
import { ComposerRecipientFields } from "./composer-recipient-fields";
import {
  draftRecipientAddresses,
  recipientField,
  validateComposerRecipients,
} from "./composer-recipients";
import type { RecipientFieldValue } from "./composer-recipients";
import { notifyOutboundResult } from "./outbound-notification";
import { ReplyToWarning } from "./reply-to-warning";
import { forgetSharedMessage, sharedMessage } from "./shared-compose";
import type { Mailbox } from "./types";
import { useComposerAttachmentPreflight } from "./use-composer-attachment-preflight";
import { useComposerCore } from "./use-composer-core";
import {
  useComposerLeaveCheck,
  warnBeforeClosing,
} from "./use-composer-navigation";
import {
  hasContentToSend,
  useComposerSubmission,
} from "./use-composer-submission";
import { useDraftAutosave } from "./use-draft-autosave";
import type { DraftContent, ForwardSource, SavedDraft } from "./use-drafts";

const EMPTY_RECIPIENT_FIELD: RecipientFieldValue = {
  recipients: [],
  input: "",
};

/** Below Tailwind's `sm`, the composer covers the screen. */
const PHONE_QUERY = "(max-width: 639.98px)";

function usePhoneLayout() {
  return useSyncExternalStore(
    (onChange) => {
      const media = matchMedia(PHONE_QUERY);
      media.addEventListener("change", onChange);

      return () => media.removeEventListener("change", onChange);
    },
    () => matchMedia(PHONE_QUERY).matches,
    () => false
  );
}

/**
 * Where focus goes when the composer closes: what opened it, else a New
 * message button on screen.
 */
function composerOpener(opener: Element | null) {
  return [opener, ...document.querySelectorAll("[data-compose-opener]")].find(
    (element): element is HTMLElement =>
      element instanceof HTMLElement && element.checkVisibility()
  );
}

export function ComposeWindow({
  mailbox,
  forwardedMessage,
  draft,
  draftId,
  discarded,
  onClose,
}: {
  mailbox: Mailbox;
  forwardedMessage?: ForwardSource;
  /** A saved draft to reopen. */
  draft?: SavedDraft;
  /** The id this composer's draft is saved under. */
  draftId: string;
  /** Its draft was discarded from the Drafts list. */
  discarded: boolean;
  /** It closed; `ended` when its draft is gone (sent or discarded), not just put away. */
  onClose: (ended?: boolean) => void;
}) {
  // What another app shared, when the composer opened for it (/share).
  // oxlint-disable-next-line react/hook-use-state -- read once; nothing sets it
  const [shared] = useState(() => (draft ? undefined : sharedMessage(draftId)));

  useEffect(() => {
    forgetSharedMessage(draftId);
  }, [draftId]);

  const [to, setTo] = useState<RecipientFieldValue>(() =>
    draft ? recipientField(draft.to) : EMPTY_RECIPIENT_FIELD
  );

  const [cc, setCc] = useState<RecipientFieldValue>(() =>
    draft ? recipientField(draft.cc) : EMPTY_RECIPIENT_FIELD
  );

  const [bcc, setBcc] = useState<RecipientFieldValue>(() =>
    draft ? recipientField(draft.bcc) : EMPTY_RECIPIENT_FIELD
  );

  const [replyTo, setReplyTo] = useState(draft?.replyTo ?? "");

  const [subject, setSubject] = useState(
    () =>
      draft?.subject ??
      (forwardedMessage
        ? forwardSubject(forwardedMessage.subject)
        : (shared?.subject ?? ""))
  );

  const [minimized, setMinimized] = useState(false);
  const section = useRef<HTMLDivElement>(null);
  const minimizeButton = useRef<HTMLButtonElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  // What had focus as the composer opened, to go back to when it closes.
  const opener = useRef(document.activeElement);
  const phone = usePhoneLayout();

  const core = useComposerCore({
    mailbox,
    draft,
    signature: forwardedMessage ? "reply" : "new",
    forwardedAttachments: forwardedMessage?.attachments.filter(
      (file) =>
        !draft?.forwardedAttachmentIds ||
        draft.forwardedAttachmentIds.includes(file.id)
    ),
  });

  const {
    session,
    snapshot,
    editor,
    activeAssets,
    dropProps,
    addFiles,
    statusError,
    attachmentListProps,
    content: reportedContent,
    editorProps,
    fileInput,
    form,
    holdsOnlyOpening,
    inlineFileInput,
    keptAttachments,
    limitError,
    readContent,
    uploadsError,
    closeUploadError,
    uploadsFailed,
    uploadsPending,
  } = core;

  const recipients = validateComposerRecipients({
    to,
    cc,
    bcc,
    replyTo,
  });

  const forwardedAttachmentIds = forwardedMessage
    ? snapshot.forwardedAttachments.map((file) => file.id)
    : undefined;

  const preflightContext = (content: ComposerContent) =>
    forwardedMessage
      ? {
          kind: "forward" as const,
          mailboxId: mailbox.id,
          sourceEmailId: forwardedMessage.id,
          forwardedAttachmentIds,
          ...sentBody(content),
        }
      : {
          kind: "compose" as const,
          mailboxId: mailbox.id,
          subject,
          ...sentBody(content),
        };

  useComposerAttachmentPreflight(
    session,
    preflightContext(reportedContent),
    activeAssets,
    snapshot.phase === "editing"
  );

  const draftContent = (
    body: ComposerContent,
    attachments: DraftContent["attachments"]
  ) =>
    ({
      kind: forwardedMessage ? "forward" : "compose",
      // A mail app's reply kept here still names the message it answers.
      sourceEmailId: forwardedMessage?.id ?? draft?.sourceEmailId ?? null,
      forwardedAttachmentIds,
      conversationId: forwardedMessage?.conversationId ?? null,
      to: draftRecipientAddresses(to),
      cc: draftRecipientAddresses(cc),
      bcc: draftRecipientAddresses(bcc),
      replyTo: replyTo.trim() || null,
      subject,
      bodyText: body.bodyText,
      bodyHtml: body.bodyHtml,
      // The editor's HTML, so the reopened editor puts the files back in place.
      editorHtml: body.editorHtml,
      attachments,
      storedImages: body.storedImages,
    }) satisfies DraftContent;

  // The body holds only what it opened with (e.g. the signature), no files.
  const untouched = (saved: Pick<DraftContent, "bodyText" | "attachments">) =>
    !draft && holdsOnlyOpening(saved);

  const autosave = useDraftAutosave({
    mailboxId: mailbox.id,
    session,
    draftId,
    restored: draft,
    content: draftContent(reportedContent, keptAttachments()),
    current: () => draftContent(readContent(), keptAttachments()),
    blank: (saved) =>
      !saved.to?.length &&
      !saved.cc?.length &&
      !saved.bcc?.length &&
      (Boolean(forwardedMessage) || !subject.trim()) &&
      snapshot.forwardedAttachments.length ===
        (forwardedMessage?.attachments.length ?? 0) &&
      untouched(saved),
    editing: snapshot.phase === "editing" && mailbox.canSend,
  });

  useComposerLeaveCheck(
    "new",
    () => core.closeUploadError ?? autosave.beforeLeave()
  );

  const submission = useComposerSubmission({
    session,
    phase: snapshot.phase,
    editor,
    validate: () => {
      if (recipients.error) return recipients.error;

      return (
        uploadsError ?? (mailbox.canSend ? null : "This mailbox is read-only")
      );
    },
    // A forward can go without a note.
    missingText: (content) => {
      const attachments = keptAttachments();

      return forwardedMessage ||
        hasContentToSend(content, attachments, () =>
          untouched({ bodyText: content.bodyText, attachments })
        )
        ? null
        : "Add text or a file to the message before sending";
    },
    context: preflightContext,
    command: (content, uploadedAttachments) => {
      const common = {
        mailboxId: mailbox.id,
        ...sentBody(content),
        uploadedAttachments,
        to: recipients.to,
        cc: recipients.cc,
        bcc: recipients.bcc,
        replyTo: recipients.replyTo,
      };

      return forwardedMessage
        ? {
            ...common,
            kind: "forward",
            sourceEmailId: forwardedMessage.id,
            forwardedAttachmentIds,
          }
        : { ...common, kind: "compose", subject };
    },
    draftForSubmission: autosave.forSubmission,
    failureLabel: "Could not send message",
    onSuccess: (result) => {
      notifyOutboundResult(result, "message");
      // Sent: the server deleted the draft.
      autosave.ended();
      onClose(true);
    },
  });

  // Discarded from the list, it closes with nothing left to save.
  const closeDiscarded = useEffectEvent(() => {
    autosave.ended();
    session.close();
    onClose(true);
  });

  useEffect(() => {
    if (discarded) closeDiscarded();
  }, [discarded]);

  const { confirm, dialog: confirmDialog } = useConfirm();
  const { busy } = submission;

  const [closing, setClosing] = useState(false);

  async function closeComposer() {
    if (closing) return;

    if (busy) {
      toast.error("Wait for the message to finish sending");

      return;
    }

    if (warnBeforeClosing(closeUploadError)) return;

    setClosing(true);
    const saved = await autosave.flush();

    if (!section.current) return;

    if (!saved) {
      setClosing(false);

      return;
    }

    session.close();
    onClose();
  }

  async function discardDraft() {
    if (busy || closing) return;

    if (
      !(await confirm({
        title: "Discard this draft?",
        description: "The message you wrote and its attachments are deleted.",
        action: "Discard draft",
        destructive: true,
      }))
    ) {
      return;
    }

    // Closing meanwhile would close it twice.
    setClosing(true);

    try {
      await autosave.discard();
    } catch (error) {
      setClosing(false);
      toast.error(
        error instanceof Error ? error.message : "Could not discard the draft"
      );

      return;
    }

    session.close();
    onClose(true);
  }

  // On a phone the composer covers the screen as a modal dialog; the
  // desktop corner window is non-modal, and stays open as focus or clicks
  // go elsewhere. Minimized, the dialog is closed but kept mounted (only
  // hidden): its editor keeps what was typed (rebuilt, it would start from
  // the draft as first opened). Restoring focuses Minimize (on opening, the
  // To field has focus already); minimizing focuses Restore, and closing
  // goes back to what opened the composer.
  return (
    <>
      {minimized ? (
        <MinimizedComposer
          subject={subject}
          restoreRef={restoreButton}
          onRestore={() => setMinimized(false)}
          onClose={closeComposer}
        />
      ) : null}
      <Dialog
        open={!minimized}
        modal={phone}
        disablePointerDismissal
        onOpenChange={(open, details) => {
          // Only Escape asks to close: in the window, not on the page beside it.
          if (open) return;

          if (
            !(details.event.target instanceof Node) ||
            !section.current?.contains(details.event.target)
          ) {
            details.cancel();

            return;
          }

          void closeComposer();
        }}
      >
        <DialogPortal keepMounted>
          <DialogPopup
            ref={section}
            aria-label="New message"
            aria-modal={phone || undefined}
            initialFocus={minimizeButton}
            finalFocus={() =>
              minimized ? restoreButton.current : composerOpener(opener.current)
            }
            className="animate-rise bg-surface ring-border fixed inset-0 z-50 flex flex-col shadow-2xl ring-1 outline-none sm:inset-auto sm:right-6 sm:bottom-6 sm:h-[min(600px,calc(100dvh-3rem))] sm:w-[min(560px,calc(100vw-2.5rem))] sm:rounded-xl"
          >
            {confirmDialog}
            {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- files can be dropped anywhere on the form */}
            <form
              ref={form}
              className="flex min-h-0 flex-1 flex-col"
              inert={closing}
              aria-busy={busy || closing}
              onSubmit={(event) => {
                event.preventDefault();
                void submission.submit();
              }}
              onDragEnter={dropProps.onDragEnter}
              onDragOver={dropProps.onDragOver}
              onDragLeave={dropProps.onDragLeave}
              onDragEnd={dropProps.onDragEnd}
              onDrop={dropProps.onDrop}
            >
              <ComposeWindowHeader
                from={draft?.fromAddress ?? mailbox.address}
                minimizeRef={minimizeButton}
                onMinimize={() => setMinimized(true)}
                onDiscard={() => void discardDraft()}
                onClose={closeComposer}
              />

              <ComposerRecipientFields
                mailboxId={mailbox.id}
                to={to}
                cc={cc}
                bcc={bcc}
                replyToInvalid={recipients.issue === "replyTo"}
                replyTo={replyTo}
                subject={subject}
                subjectReadOnly={Boolean(forwardedMessage)}
                disabled={busy}
                onToChange={setTo}
                onCcChange={setCc}
                onBccChange={setBcc}
                onReplyToChange={setReplyTo}
                onSubjectChange={setSubject}
              />

              {forwardedMessage ? (
                <>
                  <ForwardedMessageNotice message={forwardedMessage} />
                  <ReplyToWarning
                    message={forwardedMessage}
                    recipients={[
                      ...recipients.to,
                      ...recipients.cc,
                      ...recipients.bcc,
                    ]}
                  />
                </>
              ) : null}

              <ComposerEditor ref={editor} {...editorProps} shared={shared} />

              <ComposerAttachmentList
                {...attachmentListProps}
                forwarded={snapshot.forwardedAttachments}
                onRemoveForwarded={(id) =>
                  session.removeForwardedAttachment(id)
                }
              />

              <ComposeWindowFooter
                fileInput={fileInput}
                inlineFileInput={inlineFileInput}
                files={[...activeAssets, ...snapshot.forwardedAttachments]}
                error={recipients.feedback ?? statusError}
                sending={busy}
                sendDisabled={
                  busy ||
                  Boolean(recipients.error) ||
                  !mailbox.canSend ||
                  Boolean(limitError) ||
                  uploadsPending ||
                  uploadsFailed
                }
                onAddAttachments={(files) => addFiles(files, "attachment")}
                onAddInlineImages={(files) => addFiles(files, "inline")}
              />
            </form>
          </DialogPopup>
        </DialogPortal>
      </Dialog>
    </>
  );
}
