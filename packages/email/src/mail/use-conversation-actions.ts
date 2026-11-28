import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import type { ConversationPlace } from "../../shared/mail";
import {
  applyMailboxChange,
  beginOwnChange,
  captureUndo,
  expectedPlaces,
  ownChangeDone,
  ownChangeFailed,
  ownChangeKey,
  ownChangeSettled,
} from "./mail-query-cache";
import type { OwnChange, UndoSnapshot } from "./mail-query-cache";
import { bulkOwnChange, useBulkConversationAction } from "./use-mail-data";
import type {
  BulkConversationAction,
  BulkConversationInput,
} from "./use-mail-data";
import { undoSpamDecision } from "./use-mail-safety";

/** What the person is told: done, done for only some, or done for none. */
type ActionMessages = {
  /** Said at once, as the change shows; nothing said when absent. */
  done?: (count: number) => string;
  /** None changed (they moved meanwhile, or the action doesn't apply). */
  unchanged: string;
  /** Some changed; the done message, as a warning, when absent. */
  partial?: (changed: number, requested: number) => string;
  /** The mail went back into the thread it was kept out of (Not spam). */
  rejoined?: string;
};

/**
 * Follows the change's expected places at once and returns how to follow
 * the server's (`null` when it failed) where they differ.
 */
export type FollowChange = (
  expected: readonly ConversationPlace[]
) => (actual: readonly ConversationPlace[] | null) => void;

type Update = Extract<BulkConversationAction, { type: "update" }>["update"];

/** How long a toast offers Undo. */
const UNDO_TOAST_MS = 8000;

/**
 * Moving, deleting, reporting and marking conversations, the one way the
 * open conversation and a selection do. It shows at once: rows leave, the
 * open conversation closes (`follow`), the person hears it, with Undo for
 * moves. The request names the folder they were in, so a stale view can't
 * undo a newer move; the server's answer corrects what it didn't expect.
 */
export function useConversationActions(scope: {
  mailboxId: string | undefined;
  folderId: string;
  follow: FollowChange;
}) {
  const client = useQueryClient();
  const mutation = useBulkConversationAction(scope);

  // Undo of a spam verdict puts back what it moved and who it trusted.
  const undoSpam = useMutation({
    mutationKey: ownChangeKey(scope.mailboxId),
    mutationFn: ({
      mailboxId,
      undoId,
    }: {
      mailboxId: string;
      undoId: string;
      changes: OwnChange[];
    }) => undoSpamDecision(mailboxId, undoId),
    onMutate: ({ mailboxId, changes }) =>
      beginOwnChange(client, mailboxId, ...changes),
    onError: (_error, input, change) =>
      ownChangeFailed(client, input.mailboxId, change),
    onSuccess: (_result, { mailboxId, changes }, change) => {
      ownChangeDone(client, mailboxId, change);

      if (!changes.length) applyMailboxChange(client, mailboxId);

      for (const key of ["recipient-suggestions", "blocked-senders"]) {
        void client.invalidateQueries({ queryKey: [key, mailboxId] });
      }
    },
    onSettled: (_result, _error, input) =>
      ownChangeSettled(client, input.mailboxId),
  });

  /**
   * Puts the conversations an action moved back where they were, once its
   * answer says where they went: as an action of its own, shown at once.
   */
  async function undo(
    input: BulkConversationInput,
    answer: Promise<{ places: ConversationPlace[]; undoId?: string }>,
    saved: UndoSnapshot
  ) {
    let places: ConversationPlace[];

    let undoId: string | undefined;

    try {
      ({ places, undoId } = await answer);
    } catch {
      // It failed, and was put back already.
      return;
    }

    const groups = new Map<
      string,
      { sourceFolderId: string; update: Update; conversationIds: string[] }
    >();

    for (const place of places) {
      // Mail that rejoined a thread can't be taken out of it again; mail
      // reported off a thread can, as Not spam brings it back.
      const reported = input.action.type === "report";

      if ((!place.left && !undoId) || !place.folder) continue;

      if (place.conversationId !== place.from && !reported) continue;
      const sourceFolderId = place.folder;
      const back = place.previous;

      if (!back) continue;
      const key = `${sourceFolderId}\0${JSON.stringify(back)}`;

      const group = groups.get(key) ?? {
        sourceFolderId,
        update: back,
        conversationIds: [],
      };

      group.conversationIds.push(place.conversationId);
      groups.set(key, group);
    }

    if (undoId) {
      try {
        await undoSpam.mutateAsync({
          mailboxId: input.mailboxId,
          undoId,
          changes: [...groups.values()].map((group) => ({
            type: "move",
            ...group,
            undoSnapshot: saved,
          })),
        });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not undo that"
        );
      }

      return;
    }

    const results = await Promise.allSettled(
      [...groups.values()].map((group) =>
        mutation.mutateAsync({
          mailboxId: input.mailboxId,
          sourceFolderId: group.sourceFolderId,
          conversationIds: group.conversationIds,
          action: { type: "update", update: group.update, undo: true },
          undoSnapshot: saved,
        })
      )
    );

    const failed = results.find((result) => result.status === "rejected");

    if (failed) {
      toast.error(
        failed.reason instanceof Error
          ? failed.reason.message
          : "Could not undo that"
      );
    }
  }

  /**
   * How many of `conversationIds` changed; null when it failed or there was
   * nothing to do. `expected` names where they go when the cache can't
   * (a conversation marked unread leaves the reader).
   */
  async function apply(
    conversationIds: readonly string[],
    action: BulkConversationAction,
    messages: ActionMessages,
    options: { undoable?: boolean; expected?: ConversationPlace[] } = {}
  ) {
    if (!scope.mailboxId || !conversationIds.length) return null;

    const input: BulkConversationInput = {
      mailboxId: scope.mailboxId,
      sourceFolderId: scope.folderId,
      conversationIds: [...conversationIds],
      action,
    };

    // Read before the change shows: where they go, and where they were.
    const expected =
      options.expected ??
      expectedPlaces(client, scope.mailboxId, bulkOwnChange(input));

    let saved =
      options.undoable && messages.done
        ? captureUndo(client, scope.mailboxId, conversationIds)
        : undefined;

    const forgetUndo = () => {
      saved = undefined;
    };

    const answer = mutation.mutateAsync(input);
    const follow = scope.follow(expected);
    const requested = conversationIds.length;

    const undoOptions = saved
      ? {
          action: {
            label: "Undo",
            onClick: () => {
              const snapshot = saved;

              if (!snapshot) return;
              forgetUndo();
              void undo(input, answer, snapshot).finally(() =>
                snapshot.clear()
              );
            },
          },
          duration: UNDO_TOAST_MS,
          onDismiss: forgetUndo,
          onAutoClose: forgetUndo,
        }
      : undefined;

    const toastId = messages.done
      ? toast.success(messages.done(requested), undoOptions)
      : undefined;

    try {
      const result = await answer;
      const { updatedCount, places } = result;

      const rejoined =
        action.type !== "report" &&
        places.some((place) => place.conversationId !== place.from);

      if (!updatedCount) {
        forgetUndo();
        toast.warning(messages.unchanged, { id: toastId, action: undefined });
      } else if (updatedCount < requested) {
        toast.warning(
          messages.partial?.(updatedCount, requested) ??
            messages.done?.(updatedCount) ??
            messages.unchanged,
          { id: toastId }
        );
      } else if (rejoined && toastId !== undefined) {
        const reversible = "undoId" in result && result.undoId;

        if (!reversible) forgetUndo();
        toast.success(messages.rejoined ?? messages.done?.(updatedCount), {
          id: toastId,
          ...(reversible ? undoOptions : { action: undefined }),
        });
      }

      follow(places);

      return { changed: updatedCount };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Could not update mail";

      forgetUndo();

      if (toastId === undefined) toast.error(message);
      else toast.error(message, { id: toastId, action: undefined });

      follow(null);

      return null;
    }
  }

  return { apply };
}
