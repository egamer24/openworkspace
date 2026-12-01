import { responseJson } from "@open-workspace/core/ui";
import type { SharedContent } from "@open-workspace/core/ui";
import type {
  AttachmentActionContext,
  MessageActionContext,
  RecipientSuggestion,
} from "@open-workspace/email/client";
import { toast } from "sonner";

import { NOTE_BODY_MAX, NOTE_TITLE_MAX } from "../shared/module";
import { notesApi } from "./api";

/** Writes a note as the signed-in person; mail shows a failure. */
export async function addNote(title: string, body: string) {
  await responseJson(
    await notesApi.api.notes.$post({
      json: {
        title: title.slice(0, NOTE_TITLE_MAX),
        body: body.slice(0, NOTE_BODY_MAX),
      },
    })
  );
}

/** Mail's "Create note" on a message: its subject, sender and date. */
export async function noteFromMessage(context: MessageActionContext) {
  const sender = context.from.name
    ? `${context.from.name} <${context.from.address}>`
    : context.from.address;

  await addNote(
    context.subject,
    `From ${sender}, ${new Date(context.date).toLocaleString("en")}`
  );
  toast.success("Note created");
}

/** Mail's "Save as note" on an attachment: a text file's text, else its name. */
export async function noteFromAttachment(context: AttachmentActionContext) {
  const { attachment } = context;

  const body = attachment.contentType.startsWith("text/")
    ? await (await context.content()).text()
    : `${attachment.filename} (${attachment.contentType})`;

  await addNote(attachment.filename, body);
  toast.success("Note saved");
}

const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu;

/** The addresses a note's text mentions. */
export function mentionedAddresses(text: string) {
  return text.match(ADDRESS) ?? [];
}

/** Mail's recipient source: addresses your notes mention that match `query`. */
export async function mentionedRecipients(
  query: string,
  { signal }: { signal: AbortSignal }
) {
  const { notes } = await responseJson(
    await notesApi.api.notes.$get({}, { init: { signal } })
  );

  const wanted = query.toLowerCase();

  const addresses = new Set(
    notes
      .flatMap((note) => mentionedAddresses(`${note.title}\n${note.body}`))
      .filter((address) => address.toLowerCase().includes(wanted))
  );

  return [...addresses].map(
    (address) => ({ address }) satisfies RecipientSuggestion
  );
}

/** The share target "Save as note": the title, text, link and text files. */
export async function noteFromShare(
  shared: SharedContent,
  app: { navigate: (to: string) => void }
) {
  const files = await Promise.all(shared.files.map((file) => file.text()));

  const body = [shared.text, shared.url, ...files].filter(Boolean).join("\n\n");

  const title =
    shared.title ??
    shared.text?.split("\n")[0] ??
    shared.files[0]?.name ??
    "Shared";

  await addNote(title, body);
  toast.success("Note saved");
  app.navigate("/notes");
}
