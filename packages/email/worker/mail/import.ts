/** Storing existing messages in a mailbox: the import routes, JMAP Email/import and backup restores all go through here. */
import { createDb } from "@open-workspace/core/module";
import { mailboxAccess } from "@open-workspace/core/schema";
import { eq } from "drizzle-orm";

import type { ImportPlacement } from "../../shared/mail-import";
import { mailboxStub } from "../mailbox";
import type {
  ImportMessageInput,
  ImportMessageResult,
  ImportOriginal,
} from "../mailbox/support";
import { inboundMessageId, rawMessageId } from "./inbound";
import { mailboxAliases } from "./outgoing-context";
import { rawMessageKey } from "./storage-keys";

async function importIdOf(importKey: string | Uint8Array<ArrayBuffer>) {
  return `imp_${(await sha256Hex(importKey)).slice(0, 32)}`;
}

/** The id a message imported under `importKey` has in its mailbox. */
export async function importedEmailId(importKey: string) {
  return inboundMessageId(await importIdOf(importKey));
}

export async function importedConversationId(thread: string) {
  return `conv_imp_${(await sha256Hex(thread)).slice(0, 32)}`;
}

async function sha256Hex(value: string | Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    value instanceof Uint8Array ? value : new TextEncoder().encode(value)
  );

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** Mail sent to oneself can share its Message-ID with the received copy. */
export function importCopyKey(
  raw: Uint8Array,
  direction: ImportMessageInput["direction"]
) {
  if (!direction) return null;
  const messageId = rawMessageId(raw);

  return messageId ? { messageId, direction } : null;
}

/**
 * Stores one raw message in a mailbox as an import: kept once per
 * `importKey` (and per Message-ID), read for everyone who can open the
 * mailbox when `seen`, threaded by `thread` when given.
 */
export async function importRawMessage(
  input: {
    env: Env;
    mailbox: { id: string; address: string };
    raw: Uint8Array;
    /** The message's id at its source (or its bytes); importing it again does nothing. */
    importKey: string | Uint8Array<ArrayBuffer>;
    receivedAt: number | null;
    placement: ImportPlacement;
    folderName: string | null;
    thread: string | null;
    direction: "incoming" | "outgoing" | null;
    /** A backup's ids for the message in this mailbox: see `ImportMessageInput`. */
    original?: ImportOriginal;
    linkedFiles?: ImportMessageInput["linkedFiles"];
  } & ({ seen: boolean } | { seenBy: string[] })
) {
  const { env, mailbox: target, raw } = input;
  const mailbox = mailboxStub(env, target.id);
  const importId = await importIdOf(input.importKey);
  const original = input.original ?? null;

  const conversationId = input.thread
    ? await importedConversationId(input.thread)
    : null;

  const direction =
    input.direction ?? (input.placement === "sent" ? "outgoing" : null);

  const known = await mailbox.findImported(
    inboundMessageId(importId),
    original,
    conversationId,
    importCopyKey(raw, direction)
  );

  if (known) {
    const duplicate: ImportMessageResult = { status: "duplicate", ...known };

    return duplicate;
  }

  const rawObjectKey = rawMessageKey(target.id, importId);
  await env.MAIL_STORAGE.put(rawObjectKey, raw, {
    httpMetadata: { contentType: "message/rfc822" },
  });

  const [readers, aliases] = await Promise.all([
    "seen" in input && input.seen
      ? createDb(env.DB)
          .select({ userId: mailboxAccess.userId })
          .from(mailboxAccess)
          .where(eq(mailboxAccess.mailboxId, target.id))
      : [],
    direction === null ? mailboxAliases(env.DB, target.id) : [],
  ]);

  const result: ImportMessageResult = await mailbox.importMessage({
    importId,
    rawObjectKey,
    mailboxAddress: target.address,
    aliases: aliases.map((alias) => alias.address),
    receivedAt: input.receivedAt,
    placement: input.placement,
    folderName: input.folderName,
    seenBy: "seenBy" in input ? input.seenBy : readers.map((row) => row.userId),
    conversationId,
    original,
    linkedFiles: input.linkedFiles,
    direction,
  });

  return result;
}
