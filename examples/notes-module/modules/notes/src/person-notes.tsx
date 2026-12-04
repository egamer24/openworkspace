import type { AdminUser } from "@open-workspace/core/ui";
import {
  AdminPanelBody,
  AdminPanelHeader,
  adminPanelClass,
  Button,
  responseJson,
  useConfirm,
} from "@open-workspace/core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, NotebookPen, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { notesApi } from "./api";

/**
 * Notes' panel below a person's card under Administration → People: how
 * many notes they wrote, and deleting them. It saves on its own, through
 * routes guarded with "manage_people".
 */
export function PersonNotes({ user }: { user: AdminUser }) {
  const client = useQueryClient();
  const { confirm, dialog } = useConfirm();
  const queryKey = ["admin", "note-authors", user.id];

  const written = useQuery({
    queryKey,
    queryFn: async () =>
      responseJson(
        await notesApi.api.admin["note-authors"][":userId"].$get({
          param: { userId: user.id },
        })
      ),
  });

  const remove = useMutation({
    mutationFn: async () =>
      responseJson(
        await notesApi.api.admin["note-authors"][":userId"].$delete({
          param: { userId: user.id },
        })
      ),
    onSuccess: async () => {
      toast.success("Notes deleted");
      await client.invalidateQueries({ queryKey });
    },
    onError: (error) => toast.error(error.message),
  });

  const notes = written.data?.count ?? 0;

  return (
    <section aria-label="Notes" className={adminPanelClass}>
      <AdminPanelHeader
        Icon={NotebookPen}
        title="Notes"
        description="What this person wrote."
      />
      <AdminPanelBody className="flex items-center justify-between gap-3">
        <p className="text-muted-foreground text-xs">
          {written.isPending
            ? "Counting notes…"
            : written.isError
              ? "Could not count their notes."
              : notes === 0
                ? "No notes yet."
                : `${notes} ${notes === 1 ? "note" : "notes"}`}
        </p>
        {notes > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={remove.isPending}
            onClick={async () => {
              const confirmed = await confirm({
                title: `Delete ${user.name}'s notes?`,
                description: "Their notes are deleted for good.",
                action: "Delete notes",
                destructive: true,
              });

              if (confirmed) remove.mutate();
            }}
          >
            {remove.isPending ? (
              <LoaderCircle className="animate-spin" />
            ) : (
              <Trash2 />
            )}
            Delete their notes
          </Button>
        ) : null}
      </AdminPanelBody>
      {dialog}
    </section>
  );
}
