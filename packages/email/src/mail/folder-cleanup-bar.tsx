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
  responseJson,
} from "@open-workspace/core/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import type { ConversationPlace } from "../../shared/mail";
import { mailApi } from "../lib/mail-api";
import { focusListAfter } from "./mail-focus";
import {
  beginOwnChange,
  expectedPlaces,
  ownChangeDone,
  ownChangeFailed,
  ownChangeKey,
  ownChangeSettled,
} from "./mail-query-cache";
import type { FollowChange } from "./use-conversation-actions";

function plural(count: number) {
  return `${count} ${count === 1 ? "conversation" : "conversations"}`;
}

/**
 * The server deletes in batches; keeps asking until nothing is left.
 * `progress` holds what went, also when a later batch fails.
 */
async function emptyAll(
  mailboxId: string,
  folder: "trash" | "spam",
  progress: { deleted: number; places: ConversationPlace[] }
) {
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each batch deletes what the last one left
    const result = await responseJson(
      // oxlint-disable-next-line eslint/no-await-in-loop -- same request as above
      await mailApi.api.mail.mailboxes[":id"].folders[":folder"].empty.$post({
        param: { id: mailboxId, folder },
      })
    );

    progress.deleted += result.deleted;
    progress.places.push(...result.places);

    if (!result.remaining || !result.deleted) return;
  }
}

/**
 * The line above Trash and Spam: how long mail stays (from `Email({ retention })`)
 * and, with send access, "Empty". The caller hides it when the folder is empty.
 */
export function FolderCleanupBar({
  mailboxId,
  folder,
  folderName,
  conversationCount,
  retentionDays,
  canEmpty,
  follow,
}: {
  mailboxId: string;
  folder: "trash" | "spam";
  folderName: string;
  conversationCount: number;
  retentionDays: number | null;
  canEmpty: boolean;
  /** Where the deleted conversations go, for the view to follow (`followChange`). */
  follow: FollowChange;
}) {
  const client = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const couldNot = `${folderName} couldn't be emptied`;

  // The folder empties at once (the confirmation came first); it comes back
  // only if nothing could be deleted.
  const emptying = useMutation({
    mutationKey: ownChangeKey(mailboxId),
    mutationFn: async () => {
      const places: ConversationPlace[] = [];
      const progress = { deleted: 0, places };

      try {
        await emptyAll(mailboxId, folder, progress);

        return { progress, failure: null };
      } catch (error) {
        if (!progress.deleted) throw error;

        // Earlier batches went: the list and the open conversation follow.
        return {
          progress,
          failure: error instanceof Error ? error.message : couldNot,
        };
      }
    },
    onMutate: () =>
      beginOwnChange(client, mailboxId, { type: "empty", folder }),
    onError: (_error, _input, change) =>
      ownChangeFailed(client, mailboxId, change),
    onSuccess: (_result, _input, change) =>
      ownChangeDone(client, mailboxId, change),
    onSettled: () => ownChangeSettled(client, mailboxId),
  });

  if (!retentionDays && !canEmpty) return null;

  async function empty() {
    // The bar goes with the mail, and focus (on its button) with it.
    focusListAfter([]);
    setConfirmOpen(false);

    // A conversation open from this folder goes with it.
    const followAnswer = follow(
      expectedPlaces(client, mailboxId, { type: "empty", folder })
    );

    try {
      const { progress, failure } = await emptying.mutateAsync();

      if (failure) {
        toast.error(
          `${plural(progress.deleted)} deleted permanently; the rest couldn't be. ${failure}`
        );
      } else {
        toast.success(`${plural(progress.deleted)} deleted permanently`);
      }

      followAnswer(progress.places);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : couldNot);
      followAnswer(null);
    }
  }

  return (
    <>
      <p className="text-muted-foreground border-border flex flex-wrap items-center justify-center gap-x-1 border-b px-4 py-1.5 text-center text-xs">
        {retentionDays && (
          <span>
            Conversations are deleted after {retentionDays}{" "}
            {retentionDays === 1 ? "day" : "days"} in {folderName}.
          </span>
        )}
        {retentionDays && canEmpty && <span aria-hidden>·</span>}
        {canEmpty && (
          <Button
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs"
            disabled={emptying.isPending}
            onClick={() => setConfirmOpen(true)}
          >
            {emptying.isPending && <LoaderCircle className="animate-spin" />}
            Empty {folderName}
          </Button>
        )}
      </p>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Empty {folderName}?</AlertDialogTitle>
            <AlertDialogDescription>
              All {plural(conversationCount)} in {folderName} and their
              attachments will be deleted for everyone. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              type="button"
              variant="destructive"
              onClick={() => void empty()}
            >
              Empty {folderName}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
