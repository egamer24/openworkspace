import { useState } from "react";
import { toast } from "sonner";

import { conversationFolder } from "../../shared/folder-order";
import { MAX_BULK_CONVERSATION_COUNT } from "../../shared/mail";
import { canArchiveOrRestore } from "./conversation-actions-model";
import { focusListAfter, rowsAround } from "./mail-focus";
import type { ConversationSummary } from "./types";
import { useConversationActions } from "./use-conversation-actions";
import type { FollowChange } from "./use-conversation-actions";
import { useDiscardDrafts } from "./use-drafts";
import type { BulkConversationAction } from "./use-mail-data";

type SelectedDraft = { id: string; version: number };

const EMPTY_SELECTION = new Map<string, SelectedDraft | null>();

function selectedDraft(row: ConversationSummary) {
  return row.draftId === null
    ? null
    : { id: row.draftId, version: row.draftVersion };
}

type SelectionState = {
  scope: string;
  active: boolean;
  rows: Map<string, SelectedDraft | null>;
};

function label(count: number) {
  return count === 1 ? "conversation" : "conversations";
}

export function useConversationSelection({
  scope,
  mailboxId,
  folderId,
  conversations,
  follow,
  onDraftsDiscarded,
}: {
  scope: string;
  mailboxId?: string;
  folderId: string;
  /** Where an action takes conversations, for the view to follow (`followChange`). */
  follow: FollowChange;
  /** Drafts discarded from the list: a composer open on one closes. */
  onDraftsDiscarded: (draftIds: readonly string[]) => void;
  conversations: ConversationSummary[];
}) {
  const [state, setState] = useState<SelectionState>({
    scope,
    active: false,
    rows: EMPTY_SELECTION,
  });

  if (state.scope !== scope) {
    // Scope owns selection. Reset it before rendering the new list so browser
    // Back/Forward cannot revive IDs from an earlier visit to the same scope.
    setState({ scope, active: false, rows: EMPTY_SELECTION });
  }

  const actions = useConversationActions({ mailboxId, folderId, follow });
  const discardMutation = useDiscardDrafts();
  const active = state.scope === scope && state.active;
  const selected = active ? state.rows : EMPTY_SELECTION;
  const selectedIds = new Set(selected.keys());

  const selectedConversations = conversations.filter((conversation) =>
    selectedIds.has(conversation.conversationId)
  );

  function start() {
    if (discardMutation.isPending) return;
    setState({ scope, active: true, rows: EMPTY_SELECTION });
  }

  // Only this scope's selection: an action finishing after the person
  // moved on leaves the selection they made since.
  function exit() {
    setState((current) =>
      current.scope === scope
        ? { scope, active: false, rows: EMPTY_SELECTION }
        : current
    );
  }

  function toggle(row: ConversationSummary) {
    const { conversationId } = row;

    if (discardMutation.isPending) return;

    if (
      !selectedIds.has(conversationId) &&
      selectedIds.size >= MAX_BULK_CONVERSATION_COUNT
    ) {
      toast.warning(
        `Select up to ${MAX_BULK_CONVERSATION_COUNT} conversations at a time.`
      );

      return;
    }

    setState((current) => {
      const rows = new Map(current.scope === scope ? current.rows : []);

      if (rows.has(conversationId)) rows.delete(conversationId);
      else rows.set(conversationId, selectedDraft(row));

      return { scope, active: true, rows };
    });
  }

  function toggleAllLoaded() {
    if (discardMutation.isPending) return;

    if (conversations.length > MAX_BULK_CONVERSATION_COUNT) {
      toast.warning(
        `Select up to ${MAX_BULK_CONVERSATION_COUNT} conversations at a time.`
      );

      return;
    }

    setState((current) => {
      const rows = current.scope === scope ? current.rows : EMPTY_SELECTION;

      const allLoadedSelected =
        conversations.length > 0 &&
        conversations.every((conversation) =>
          rows.has(conversation.conversationId)
        );

      return {
        scope,
        active: true,
        rows: allLoadedSelected
          ? EMPTY_SELECTION
          : new Map(
              conversations.map((row) => [
                row.conversationId,
                rows.get(row.conversationId) ?? selectedDraft(row),
              ])
            ),
      };
    });
  }

  /** The selected conversations an action applies to: read state and spam verdicts concern received mail only. */
  function idsFor(action: BulkConversationAction) {
    const received =
      action.type === "read" ||
      action.type === "report" ||
      action.type === "not_spam";

    return selectedConversations
      .filter((row) => {
        if (action.type !== "update") return !received || row.hasIncoming;

        if (row.draftId !== null) return false;

        const { mailboxState, folderId: destination } = action.update;

        if (destination !== undefined) {
          return conversationFolder(row) !== (destination ?? "inbox");
        }

        if (mailboxState === "archive" || mailboxState === "active") {
          return canArchiveOrRestore(row, mailboxState);
        }

        return true;
      })
      .map((conversation) => conversation.conversationId);
  }

  /**
   * The toolbar the action was picked in goes with the selection: focus
   * goes to the row after the first selected one that stays, or that row
   * when they all stay (marked read or unread).
   */
  function focusAfterAction(staying: boolean) {
    focusListAfter(rowsAround(conversations, selectedIds, staying));
  }

  /** Acts on the selection, which closes at once as the rows change. */
  function run(action: BulkConversationAction, verb: string) {
    focusAfterAction(action.type === "read");
    exit();
    void actions.apply(
      idsFor(action),
      action,
      {
        done: (count) => `${count} ${label(count)} ${verb}`,
        partial: (count, requested) =>
          `${count} of ${requested} ${label(requested)} ${verb}. The rest no longer matched this action.`,
        unchanged: `No ${label(2)} ${verb}. They no longer matched this action.`,
      },
      { undoable: action.type === "update" }
    );
  }

  /** Reports the received mail of each selected conversation. */
  function report() {
    focusAfterAction(false);
    exit();
    void actions.apply(
      idsFor({ type: "report" }),
      { type: "report" },
      {
        done: (count) => `${count} ${label(count)} reported as spam`,
        unchanged: "None of them had mail to report any more",
      },
      { undoable: true }
    );
  }

  /** Not spam for the received mail of each selected conversation. */
  function notSpam() {
    focusAfterAction(false);
    exit();
    void actions.apply(
      idsFor({ type: "not_spam" }),
      { type: "not_spam" },
      {
        done: (count) => `${count} ${label(count)} marked as not spam`,
        partial: (count, requested) =>
          `${count} of ${requested} conversations marked as not spam; the rest had left Spam`,
        unchanged: "None of them is in Spam any more",
      },
      { undoable: true }
    );
  }

  /** Deletes the selected Drafts rows' drafts. */
  function discardDrafts() {
    // Check the revision the person selected, even if the list refreshed since.
    const drafts = selectedConversations.flatMap(
      (row) => selected.get(row.conversationId) ?? []
    );

    if (!mailboxId || !drafts.length) return;
    discardMutation.mutate(
      { mailboxId, drafts },
      {
        onSuccess: ({ discarded }) => {
          if (discarded.length < drafts.length) {
            const count = discarded.length
              ? `${discarded.length} of ${drafts.length} drafts discarded. `
              : "";

            toast.error(
              `${
                count
              }Drafts changed or were removed. Reopen them before discarding.`
            );
          } else {
            toast.success(
              `${discarded.length} ${discarded.length === 1 ? "draft" : "drafts"} discarded`
            );
          }

          focusAfterAction(false);
          exit();
          onDraftsDiscarded(discarded);
        },
        onError: (error) => toast.error(error.message),
      }
    );
  }

  return {
    active,
    selectedIds,
    selectedConversations,
    allLoadedSelected:
      conversations.length > 0 &&
      selectedConversations.length === conversations.length,
    pending: discardMutation.isPending,
    report,
    notSpam,
    discardDrafts,
    start,
    exit,
    toggle,
    toggleAllLoaded,
    run,
  };
}
