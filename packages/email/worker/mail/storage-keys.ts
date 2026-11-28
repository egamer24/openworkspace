/**
 * Where a mailbox keeps a message's raw MIME (`rawMimeR2Key`): received mail
 * under its delivery or import id, sent mail under its send attempt id.
 */
export function rawMessageKey(mailboxId: string, id: string) {
  return `${mailboxPrefix(mailboxId)}raw/${id}.eml`;
}

/** Where everything a mailbox keeps in mail storage is. */
export function mailboxPrefix(mailboxId: string) {
  return `mailboxes/${mailboxId}/`;
}

/** Where a stored message's own files are (its HTML body, its attachments). */
export function messagePrefix(mailboxId: string, emailId: string) {
  return `${mailboxPrefix(mailboxId)}messages/${emailId}/`;
}

/** What an Office file's PDF preview is named after: its key, then this. */
export const OFFICE_PREVIEW_SUFFIX = ".preview.pdf";

/** Where the PDF preview of the Office file at `sourceKey` is kept. */
export function officePreviewKey(sourceKey: string) {
  return `${sourceKey}${OFFICE_PREVIEW_SUFFIX}`;
}

/** A mailbox owns, and may delete, only what it keeps under its own prefix. */
export function mailboxOwnsObject(mailboxId: string, key: string) {
  return key.startsWith(mailboxPrefix(mailboxId));
}

/** The mailbox whose prefix holds `key`, if it is a mailbox's object. */
export function objectMailboxId(key: string) {
  return /^mailboxes\/([^/]+)\//u.exec(key)?.[1] ?? null;
}
