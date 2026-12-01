import type { ClientModule } from "@open-workspace/core/ui";
// Declares mail's slots (`extensions` below). Types only: without mail
// installed, its entries are never shown.
// oxlint-disable-next-line import/no-empty-named-blocks, unicorn/require-module-specifiers -- imported for its slot declarations
import type {} from "@open-workspace/email/client";
import {
  FilePlus2,
  Link2,
  NotebookPen,
  NotebookTabs,
  ScrollText,
} from "lucide-react";
import { lazy } from "react";

import {
  MANAGE_NOTES,
  NOTES_MODULE,
  NOTES_PATH,
  notesWebhookEvents,
} from "../shared/module";

/**
 * Notes' part of the browser app; `Notes()` points the build here. The entry
 * stays light: each screen is its own lazy chunk.
 */
const notes: ClientModule = {
  name: NOTES_MODULE,
  app: { label: "Notes", Icon: NotebookPen, path: NOTES_PATH },
  routes: [
    {
      path: NOTES_PATH,
      Component: lazy(() =>
        import("./notes-page").then((module) => ({ default: module.NotesPage }))
      ),
    },
  ],
  settings: [
    {
      id: "notes",
      label: "Notes",
      description: "How your notes are listed.",
      Icon: NotebookPen,
      Component: lazy(() =>
        import("./notes-settings").then((module) => ({
          default: module.NotesSettings,
        }))
      ),
    },
  ],
  admin: [
    {
      id: "notes",
      label: "Notes",
      Icon: ScrollText,
      permission: MANAGE_NOTES,
      title: "Notes",
      description: "Every note in the workspace, newest first.",
      Component: lazy(() =>
        import("./notes-admin").then((module) => ({
          default: module.NotesAdmin,
        }))
      ),
    },
  ],
  // A person's notes in their card under Administration → People.
  person: [
    {
      id: "notes",
      Component: lazy(() =>
        import("./person-notes").then((module) => ({
          default: module.PersonNotes,
        }))
      ),
    },
  ],
  // Where the system's share sheet can send things (the installed app).
  shareTargets: [
    {
      id: "notes.save",
      label: "Save as note",
      Icon: NotebookPen,
      accepts: { text: true, files: ["text/*"] },
      open: async (shared, app) =>
        (await import("./mail-actions")).noteFromShare(shared, app),
    },
  ],
  // What the `notes` table's cascade deletes with a person.
  personErasure: "Their notes are deleted.",
  extensions: {
    "email.messageActions": [
      {
        id: "notes.create",
        label: "Create note",
        Icon: NotebookPen,
        run: async (context) =>
          (await import("./mail-actions")).noteFromMessage(context),
      },
    ],
    "email.attachmentActions": [
      {
        id: "notes.save",
        label: "Save as note",
        Icon: FilePlus2,
        run: async (context) =>
          (await import("./mail-actions")).noteFromAttachment(context),
      },
    ],
    "email.composerSources": [
      {
        id: "notes",
        label: "Notes",
        Icon: NotebookPen,
        Component: lazy(() =>
          import("./mail-parts").then((module) => ({
            default: module.NotePicker,
          }))
        ),
      },
    ],
    "email.recipientSources": [
      {
        id: "notes.mentioned",
        search: async (query, options) =>
          (await import("./mail-actions")).mentionedRecipients(query, options),
      },
    ],
    "email.messagePanels": [
      {
        id: "notes.sender",
        label: "Notes about sender",
        Icon: NotebookTabs,
        Component: lazy(() =>
          import("./mail-parts").then((module) => ({
            default: module.SenderNotes,
          }))
        ),
      },
    ],
    "email.composerInserts": [
      {
        id: "notes.link",
        label: "Link to a note",
        Icon: Link2,
        Component: lazy(() =>
          import("./mail-parts").then((module) => ({
            default: module.NoteLinkPicker,
          }))
        ),
      },
    ],
    "email.messageCards": [
      {
        id: "notes.attached",
        contentTypes: ["text/markdown"],
        Component: lazy(() =>
          import("./mail-parts").then((module) => ({
            default: module.NoteCard,
          }))
        ),
      },
    ],
  },
  webhookEvents: notesWebhookEvents,
};

export default notes;
