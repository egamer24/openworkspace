import {
  Badge,
  Button,
  useConfirm,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@open-workspace/core/ui";
import {
  Check,
  ChevronDown,
  LoaderCircle,
  Paperclip,
  Reply,
  ReplyAll,
  Send,
  Users,
  X,
} from "lucide-react";
import { useImperativeHandle, useState } from "react";
import type { Ref } from "react";
import { toast } from "sonner";

import { normalizeExternalEmailAddress } from "../../shared/mail";
import { ComposerAttachmentList } from "./composer-attachment-list";
import { ComposerEditor } from "./composer-editor";
import type { ComposerContent } from "./composer-editor";
import { sentBody } from "./composer-editor-document";
import {
  draftRecipientAddresses,
  recipientsWithPendingInput,
  recipientField,
  validateComposerRecipients,
} from "./composer-recipients";
import type { RecipientFieldValue } from "./composer-recipients";
import { notifyOutboundResult } from "./outbound-notification";
import { RecipientCombobox } from "./recipient-combobox";
import { ReplyToWarning } from "./reply-to-warning";
import type { Mailbox, ReplySource, ReplyActionMode } from "./types";
import { useComposerAttachmentPreflight } from "./use-composer-attachment-preflight";
import { useComposerCore } from "./use-composer-core";
import { useComposerLeaveCheck } from "./use-composer-navigation";
import {
  hasContentToSend,
  useComposerSubmission,
} from "./use-composer-submission";
import { useDraftAutosave } from "./use-draft-autosave";
import { newDraftId } from "./use-drafts";
import type { DraftContent, SavedDraft } from "./use-drafts";
import type { SubmittedMessage } from "./use-mail-send";
import { useReplyCc } from "./use-reply-cc";

export type SentReply = Pick<
  SubmittedMessage,
  "messageId" | "conversationId" | "detached"
>;

/** What the conversation asks the open reply box before replacing it. */
export type ReplyHandle = {
  /** Something was written: replacing the reply would lose it. */
  hasContent: () => boolean;
  /** Stops saving and deletes its draft. */
  discard: () => Promise<void>;
};

const EMPTY_RECIPIENT_FIELD: RecipientFieldValue = {
  recipients: [],
  input: "",
};

function recipientAddressSet(value: RecipientFieldValue) {
  return new Set(
    recipientsWithPendingInput(value).map(({ address }) =>
      normalizeExternalEmailAddress(address)
    )
  );
}

export function ConversationReply({
  mailbox,
  parent,
  mode,
  onModeChange,
  onCancel,
  onSent,
  draft,
  ref,
}: {
  mailbox?: Mailbox;
  parent: ReplySource;
  mode: ReplyActionMode;
  onModeChange: (mode: ReplyActionMode) => void;
  onCancel: () => void;
  onSent: (result: SentReply) => void;
  /** A saved reply to this message to reopen. */
  draft?: SavedDraft;
  ref?: Ref<ReplyHandle>;
}) {
  const action = findAction(parent, mode);

  const core = useComposerCore({ mailbox, draft, signature: "reply" });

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
    uploadsFailed,
    uploadsPending,
  } = core;

  const initialCc = draft?.cc ?? action?.cc ?? [];

  const { value: cc, onChange: setCc } = useReplyCc(
    action?.cc ?? [],
    draft?.cc
  );

  const initialBcc = draft?.bcc ?? action?.bcc ?? [];

  const [bcc, setBcc] = useState<RecipientFieldValue>(() =>
    recipientField(initialBcc)
  );

  const [ccOpened, setCcOpened] = useState(Boolean(draft?.cc.length));

  const showCc = ccOpened || Boolean(action?.cc.length);

  const [showBcc, setShowBcc] = useState(Boolean(initialBcc.length));
  const ccAddresses = draftRecipientAddresses(cc);
  const bccAddresses = draftRecipientAddresses(bcc);

  const recipients = validateComposerRecipients({
    to: recipientField(action?.to ?? []),
    cc,
    bcc,
  });

  const footerError = recipients.feedback ?? statusError;

  const preflightContext = (content: ComposerContent) => ({
    kind: "reply" as const,
    mailboxId: mailbox?.id ?? "",
    sourceEmailId: parent.id,
    mode: action?.mode ?? mode,
    cc: recipients.cc,
    bcc: recipients.bcc,
    ...sentBody(content),
  });

  useComposerAttachmentPreflight(
    session,
    preflightContext(reportedContent),
    activeAssets,
    snapshot.phase === "editing" && Boolean(mailbox && action)
  );

  // One id for the reply box's lifetime: created once, never replaced.
  // oxlint-disable-next-line react/hook-use-state -- the lazy initializer keeps one id; there is nothing to set
  const [draftId] = useState(() => draft?.id ?? newDraftId());

  const draftContent = (
    body: ComposerContent,
    attachments: DraftContent["attachments"]
  ) =>
    ({
      kind: "reply",
      sourceEmailId: parent.id,
      conversationId: parent.conversationId,
      replyMode: action?.mode ?? mode,
      // Shown in the drafts list; sending works out the recipients again.
      to: action?.to ?? [],
      cc: ccAddresses,
      bcc: bccAddresses,
      replyTo: null,
      subject: parent.subject,
      bodyText: body.bodyText,
      bodyHtml: body.bodyHtml || null,
      // The editor's HTML, so the reopened editor puts the files back in place.
      editorHtml: body.editorHtml || null,
      attachments,
      storedImages: body.storedImages,
    }) satisfies DraftContent;

  // Compare against the reply as opened, including recipients supplied by Reply all.
  // oxlint-disable-next-line react/hook-use-state -- the opening is fixed for this editor
  const [opening] = useState(() => ({
    reopened: Boolean(draft),
    mode,
    cc: initialCc,
    bcc: initialBcc,
  }));

  const untouchedBody = (
    saved: Pick<DraftContent, "bodyText" | "attachments">
  ) => !opening.reopened && holdsOnlyOpening(saved);

  const blank = (saved: Pick<DraftContent, "bodyText" | "attachments">) =>
    untouchedBody(saved) &&
    mode === opening.mode &&
    bccAddresses.length === opening.bcc.length &&
    bccAddresses.every((address, index) => address === opening.bcc[index]) &&
    ccAddresses.length === opening.cc.length &&
    ccAddresses.every((address, index) => address === opening.cc[index]);

  const autosave = useDraftAutosave({
    mailboxId: mailbox?.id ?? "",
    session,
    draftId,
    restored: draft,
    content: draftContent(reportedContent, keptAttachments()),
    current: () => draftContent(readContent(), keptAttachments()),
    blank,
    editing:
      snapshot.phase === "editing" && Boolean(mailbox?.canSend && action),
  });

  useComposerLeaveCheck(
    "reply",
    () => core.closeUploadError ?? autosave.beforeLeave()
  );

  const submission = useComposerSubmission({
    session,
    phase: snapshot.phase,
    editor,
    validate: () =>
      !mailbox?.canSend || !action
        ? "Reply is no longer available"
        : (recipients.error ?? uploadsError),
    missingText: (content) => {
      const attachments = keptAttachments();

      return hasContentToSend(content, attachments, () =>
        untouchedBody({ bodyText: content.bodyText, attachments })
      )
        ? null
        : "Add text or a file to the reply before sending";
    },
    context: preflightContext,
    command: (content, uploadedAttachments) => ({
      kind: "reply",
      mailboxId: mailbox?.id ?? "",
      cc: recipients.cc,
      bcc: recipients.bcc,
      ...sentBody(content),
      uploadedAttachments,
      parentEmailId: parent.id,
      mode: action?.mode ?? mode,
    }),
    draftForSubmission: autosave.forSubmission,
    failureLabel: "Could not send reply",
    onSuccess: (result) => {
      notifyOutboundResult(result, "reply");
      autosave.ended();
      setBcc(EMPTY_RECIPIENT_FIELD);
      onSent({
        messageId: result.messageId,
        conversationId: result.conversationId,
        detached: result.detached,
      });
    },
  });

  // What the reply holds right now, not as of the editor's last report.
  const holdsNothing = () =>
    !activeAssets.length &&
    blank({
      bodyText: readContent().bodyText,
      attachments: keptAttachments(),
    });

  useImperativeHandle(ref, () => ({
    hasContent: () => !holdsNothing(),
    discard: autosave.discard,
  }));

  const { busy } = submission;
  const { confirm, dialog: confirmDialog } = useConfirm();

  const toAddresses = new Set(
    (action?.to ?? []).map(normalizeExternalEmailAddress)
  );

  const ccExcludedAddresses = new Set([
    ...toAddresses,
    ...recipientAddressSet(bcc),
  ]);

  const bccExcludedAddresses = new Set([
    ...toAddresses,
    ...recipientAddressSet(cc),
  ]);

  if (!mailbox?.canSend || !action) return null;

  async function cancel() {
    if (
      !holdsNothing() &&
      !(await confirm({
        title: "Discard this reply?",
        description: "The draft and any attachments will be deleted.",
        action: "Discard reply",
        destructive: true,
      }))
    ) {
      return;
    }

    try {
      await autosave.discard();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Could not discard the draft"
      );

      return;
    }

    onCancel();
  }

  return (
    <div>
      {confirmDialog}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- files can be dropped anywhere on the form */}
      <form
        ref={form}
        className="animate-rise border-input bg-surface focus-within:border-ring/60 focus-within:ring-ring/12 overflow-hidden rounded-lg border shadow-sm transition-shadow focus-within:ring-3"
        aria-busy={busy}
        onDragEnter={dropProps.onDragEnter}
        onDragOver={dropProps.onDragOver}
        onDragLeave={dropProps.onDragLeave}
        onDragEnd={dropProps.onDragEnd}
        onDrop={dropProps.onDrop}
        onSubmit={(event) => {
          event.preventDefault();
          void submission.submit();
        }}
      >
        <div className="border-border flex min-h-10 items-center gap-2 border-b px-2">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2"
                  disabled={busy}
                />
              }
            >
              <ReplyActionIcon mode={action.mode} />
              {action.label}
              <ChevronDown className="size-3.5" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="w-80 max-w-[calc(100vw-2rem)]"
            >
              <DropdownMenuGroup>
                <DropdownMenuLabel>
                  Recipients from this message
                </DropdownMenuLabel>
                {parent.replyPlan.actions.map((candidate) => (
                  <DropdownMenuItem
                    key={candidate.mode}
                    disabled={busy}
                    onClick={() => onModeChange(candidate.mode)}
                  >
                    <ReplyActionIcon mode={candidate.mode} />
                    <span className="min-w-0 flex-1">
                      <span className="block">{candidate.label}</span>
                      <span className="text-muted-foreground block truncate text-xs">
                        {[...candidate.to, ...candidate.cc].join(", ")}
                      </span>
                    </span>
                    {candidate.mode === mode && <Check />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          {action.mode === "reply_all" && (
            <Badge variant="secondary">
              {recipients.to.length + recipients.cc.length} people
            </Badge>
          )}
          <div className="ml-auto flex items-center">
            {!showCc && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={busy}
                onClick={() => setCcOpened(true)}
              >
                Cc
              </Button>
            )}
            {!showBcc && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                disabled={busy}
                onClick={() => setShowBcc(true)}
              >
                Bcc
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground ml-1"
              aria-label="Discard reply"
              disabled={busy}
              onClick={cancel}
            >
              <X />
            </Button>
          </div>
        </div>

        <div className="border-border text-muted-foreground truncate border-b px-3.5 py-2 text-xs">
          Replying to{" "}
          <span className="text-foreground font-semibold">
            {parent.fromName || parent.fromAddress}
          </span>
          <span aria-hidden="true"> · </span>
          {parent.preview}
        </div>
        <ReplyToWarning
          message={parent}
          recipients={[...recipients.to, ...recipients.cc, ...recipients.bcc]}
          className="border-border border-b"
        />

        {showCc && (
          <div className="border-border border-b px-3">
            <RecipientCombobox
              mailboxId={mailbox.id}
              label="Cc"
              value={cc}
              excludedAddresses={ccExcludedAddresses}
              disabled={busy}
              onChange={(value) => {
                setCcOpened(true);
                setCc(value);
              }}
            />
          </div>
        )}
        {showBcc && (
          <div className="border-border border-b px-3">
            <RecipientCombobox
              mailboxId={mailbox.id}
              label="Bcc"
              value={bcc}
              excludedAddresses={bccExcludedAddresses}
              disabled={busy}
              onChange={setBcc}
            />
          </div>
        )}

        <div className="flex h-64 flex-col">
          <ComposerEditor
            ref={editor}
            {...editorProps}
            label="Reply"
            placeholder={
              action.mode === "reply_all"
                ? "Reply to everyone"
                : action.to.length
                  ? `Reply to ${action.to.join(", ")}`
                  : "Write a reply"
            }
          />
        </div>
        <div className="border-border text-muted-foreground flex items-center gap-2 border-t px-2 py-1.5 text-sm">
          <input
            ref={fileInput}
            className="sr-only"
            type="file"
            multiple
            disabled={busy}
            onChange={(event) => {
              addFiles(Array.from(event.target.files ?? []), "attachment");
              event.target.value = "";
            }}
          />
          <input
            ref={inlineFileInput}
            className="sr-only"
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            tabIndex={-1}
            aria-hidden
            disabled={busy}
            onChange={(event) => {
              addFiles(Array.from(event.target.files ?? []), "inline");
              event.target.value = "";
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={busy}
            onClick={() => fileInput.current?.click()}
          >
            <Paperclip />
            <span className="sr-only">Add attachments</span>
          </Button>
          <span
            className={cn(
              "min-w-0 flex-1 text-xs",
              footerError && "text-destructive"
            )}
          >
            {footerError ??
              (activeAssets.length ? (
                `${activeAssets.length} attachment${activeAssets.length === 1 ? "" : "s"}`
              ) : (
                <span className="hidden sm:inline">Ctrl + Enter to send</span>
              ))}
          </span>
          <Button
            type="submit"
            size="sm"
            disabled={
              busy ||
              Boolean(recipients.error) ||
              Boolean(limitError) ||
              uploadsPending ||
              uploadsFailed
            }
          >
            {busy ? <LoaderCircle className="animate-spin" /> : <Send />}
            Send
          </Button>
        </div>

        <ComposerAttachmentList {...attachmentListProps} />
      </form>
    </div>
  );
}

/** The plan's action for the mode, else its default; none for an empty plan. */
function findAction(parent: ReplySource, requestedMode: ReplyActionMode) {
  return (
    parent.replyPlan.actions.find((action) => action.mode === requestedMode) ??
    parent.replyPlan.actions.find(
      (action) => action.mode === parent.replyPlan.defaultMode
    ) ??
    parent.replyPlan.actions[0]
  );
}

export function ReplyActionIcon({ mode }: { mode: ReplyActionMode }) {
  if (mode === "reply_all") return <ReplyAll />;

  if (mode === "reply_list") return <Users />;

  if (mode === "continue") return <Send />;

  return <Reply />;
}
