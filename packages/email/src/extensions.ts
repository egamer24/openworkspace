/**
 * `@open-workspace/email/client`: the slots mail offers other modules' client
 * parts, as `ClientModule.extensions` entries:
 *
 *     import type { MessageAction } from "@open-workspace/email/client";
 *
 *     extensions: { "email.messageActions": [createNote] }
 *
 * Types only: importing it declares the slots and adds no code to the app.
 * Mail's other files are not an API.
 */
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

/** An attachment of a stored message. */
export type MailAttachment = {
  id: string;
  filename: string;
  /** Without parameters, e.g. "text/calendar". */
  contentType: string;
  /** In bytes. */
  size: number;
};

/** What an attachment action runs with. */
export type AttachmentActionContext = {
  mailboxId: string;
  messageId: string;
  attachment: MailAttachment;
  /** Downloads the attachment; rejects if it can't. */
  content: () => Promise<Blob>;
};

/** An entry in an attachment's menu, under a message. */
export type AttachmentAction = {
  /** Unique within the module. */
  id: string;
  label: string;
  Icon: LucideIcon;
  /** A rejection is shown to the person as an error. */
  run: (context: AttachmentActionContext) => void | Promise<void>;
};

/** What a message card gets: the message and the part it is for. */
export type MessageCardProps = {
  mailboxId: string;
  messageId: string;
  part: {
    contentType: string;
    filename?: string;
    /** Downloads the part; rejects if it can't. */
    content: () => Promise<Blob>;
  };
};

/**
 * A card above a message's text, shown when the message has a part of one
 * of `contentTypes` (compared without parameters, e.g. "text/calendar" for
 * an invitation), once for its first such part.
 */
export type MessageCard = {
  id: string;
  contentTypes: string[];
  Component: ComponentType<MessageCardProps>;
};

/** What a composer source gets while it is open. */
export type ComposerSourceProps = {
  /** Attaches the files to the message, like files from this device. */
  onPick: (files: File[]) => void;
  onClose: () => void;
};

/**
 * Another place to attach files from, next to "This device" in the
 * composer's attach menu. Its component opens in a dialog titled `label`.
 */
export type ComposerSource = {
  id: string;
  label: string;
  Icon: LucideIcon;
  Component: ComponentType<ComposerSourceProps>;
};

/** What a message action runs with. */
export type MessageActionContext = {
  mailboxId: string;
  messageId: string;
  conversationId: string;
  subject: string;
  from: { name: string | null; address: string };
  /** When it was sent or received, as an ISO 8601 string. */
  date: string;
};

/** An entry in a message's "More actions" menu. */
export type MessageAction = {
  id: string;
  label: string;
  Icon: LucideIcon;
  /** A rejection is shown to the person as an error. */
  run: (context: MessageActionContext) => void | Promise<void>;
};

/** An address a recipient source suggests. */
export type RecipientSuggestion = { name?: string; address: string };

/**
 * More suggestions in the recipient fields, after mail's own, e.g. a CRM's
 * contacts. `search` gets what is typed; `signal` aborts when the text
 * changes. A source that fails or is slow never holds mail's suggestions.
 */
export type RecipientSource = {
  id: string;
  search: (
    query: string,
    options: { signal: AbortSignal }
  ) => Promise<RecipientSuggestion[]>;
};

/** What a message panel gets: the open message and its sender. */
export type MessagePanelProps = {
  mailboxId: string;
  messageId: string;
  conversationId: string;
  from: { name: string | null; address: string };
};

/**
 * A side panel next to the open conversation, about the latest incoming
 * message's sender (else the latest message's), e.g. meetings with them.
 * Its toggle is in the conversation's toolbar; one panel is open at a time,
 * in a sheet on phones.
 */
export type MessagePanel = {
  id: string;
  label: string;
  Icon: LucideIcon;
  Component: ComponentType<MessagePanelProps>;
};

/** What a composer insert puts at the cursor. */
export type ComposerInsertContent =
  | { text: string }
  | { link: { url: string; text: string } };

/** What a composer insert gets while it is open. */
export type ComposerInsertProps = {
  /** Puts the content at the cursor and closes the dialog. */
  insert: (content: ComposerInsertContent) => void;
  onClose: () => void;
};

/**
 * An entry in the composer's toolbar (the new message window's and the
 * reply's), opened in a dialog titled `label`, that inserts text or a link.
 */
export type ComposerInsert = {
  id: string;
  label: string;
  Icon: LucideIcon;
  Component: ComponentType<ComposerInsertProps>;
};

declare module "@open-workspace/core/ui" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging
  interface ClientExtensions {
    "email.attachmentActions": AttachmentAction;
    "email.messageCards": MessageCard;
    "email.composerSources": ComposerSource;
    "email.messageActions": MessageAction;
    "email.recipientSources": RecipientSource;
    "email.messagePanels": MessagePanel;
    "email.composerInserts": ComposerInsert;
  }
}
