import { Button, responseJson, Skeleton } from "@open-workspace/core/ui";
import type {
  ComposerSourceProps,
  MessageCardProps,
} from "@open-workspace/email/client";
import { useMutation, useQuery } from "@tanstack/react-query";
import { NotebookPen } from "lucide-react";
import { toast } from "sonner";

import { notesApi, notesKeys } from "./api";
import { addNote } from "./mail-actions";

/** A note sent as a file: its title is the name, its text the content. */
const NOTE_FILE_TYPE = "text/markdown";

/**
 * Mail's composer source: the person's notes, each attached as a Markdown
 * file.
 */
export function NotePicker({ onPick }: ComposerSourceProps) {
  const notes = useQuery({
    queryKey: notesKeys.own,
    queryFn: async () => responseJson(await notesApi.api.notes.$get()),
  });

  if (notes.isPending) return <Skeleton className="h-24 rounded-lg" />;

  if (notes.isError) {
    return <p className="text-destructive text-sm">{notes.error.message}</p>;
  }

  if (!notes.data.notes.length) {
    return <p className="text-muted-foreground text-sm">No notes yet.</p>;
  }

  return (
    <ul className="divide-border/70 -mx-2 divide-y" aria-label="Your notes">
      {notes.data.notes.map((note) => (
        <li key={note.id}>
          <button
            type="button"
            className="hover:bg-accent focus-visible:ring-ring w-full rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2"
            onClick={() =>
              onPick([
                new File([note.body], `${note.title}.md`, {
                  type: NOTE_FILE_TYPE,
                }),
              ])
            }
          >
            <span className="block truncate text-sm font-medium">
              {note.title}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Mail's card on a message that carries a note: adds it to the reader's. */
export function NoteCard({ part }: MessageCardProps) {
  const title = (part.filename ?? "Note").replace(/\.md$/u, "");

  const add = useMutation({
    mutationFn: async () => addNote(title, await (await part.content()).text()),
    onSuccess: () => toast.success("Note added to yours"),
    onError: (error) => toast.error(error.message),
  });

  return (
    <section
      aria-label="Attached note"
      className="bg-surface-sunken/60 ring-border flex items-center gap-3 rounded-xl px-3.5 py-2.5 ring-1"
    >
      <NotebookPen className="text-primary size-4 shrink-0" />
      <p className="min-w-0 flex-1 truncate text-sm">
        A note is attached: <span className="font-medium">{title}</span>
      </p>
      <Button
        size="sm"
        variant="outline"
        disabled={add.isPending || add.isSuccess}
        onClick={() => add.mutate()}
      >
        {add.isSuccess ? "Added" : "Add to my notes"}
      </Button>
    </section>
  );
}
