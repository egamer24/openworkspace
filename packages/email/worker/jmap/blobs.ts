import { required } from "@open-workspace/core/shared";

import { quotedContextHtml } from "../../shared/mail-html";
import { streamEml } from "../backups/stream-eml";
import { draftSenderResolver } from "../mail/draft-sender";
import { messageText, separateHtmlQuote } from "../mail/outbound-content";
import { loadComposerUpload } from "../mail/uploads";
import { mailboxStub } from "../mailbox";
import { draftContent } from "./draft-content";
import { draftHeaders, isStoredDraftId } from "./drafts";
import { ATTACHMENT_BLOB, UPLOAD_BLOB } from "./method-core";
import type { JmapAccount } from "./method-core";

/**
 * One of the person's drafts as MIME (its `draft~` blob): what the message
 * would be if sent now, with its files. Null when the draft is gone.
 */
async function draftEml(
  env: Env,
  account: JmapAccount,
  userId: string,
  draftId: string
) {
  const {
    drafts: [draft],
  } = await mailboxStub(env, account.id).jmapEmails(userId, [draftId]);

  if (!draft) return null;

  const content = await draftContent(env.MAIL_STORAGE, draft);

  return streamEml({
    id: draft.id,
    ...draftHeaders(
      await draftSenderResolver(env, account)(draft.replySenderSource),
      draft
    ),
    date: required(draft.updatedAt, "the full draft includes its date"),
    text: content.bodyText,
    html: content.bodyHtml,
    attachments: content.attachments.map((file) => ({
      filename: file.filename,
      type: file.contentType,
      disposition: file.disposition,
      contentId: file.contentId ?? undefined,
      async open() {
        const object = await env.MAIL_STORAGE.get(file.r2Key);

        if (!object) throw new Error("Draft attachment data is missing");

        return object.body;
      },
    })),
  });
}

async function readBodyPart(
  env: Env,
  account: JmapAccount,
  userId: string,
  id: string,
  html: boolean
) {
  const stub = mailboxStub(env, account.id);

  if (isStoredDraftId(id)) {
    const {
      drafts: [draft],
    } = await stub.jmapEmails(userId, [id], ["bodyValues"]);

    if (!draft) return null;
    const content = await draftContent(env.MAIL_STORAGE, draft);

    return html ? (content.bodyHtml ?? null) : content.bodyText;
  }

  const email = await stub.getEmail(id);

  if (!email) return null;

  if (!html) return messageText(email);

  if (!email.bodyHtmlR2Key) return null;
  const htmlPart = await env.MAIL_STORAGE.get(email.bodyHtmlR2Key);

  if (!htmlPart) return null;
  const quote = separateHtmlQuote(email);

  return quote
    ? (await htmlPart.text()) + quotedContextHtml(quote)
    : htmlPart.body;
}

/** Resolve the bytes advertised by Email/get inside the authorized account. */
export async function readJmapBlob(
  env: Env,
  account: JmapAccount,
  userId: string,
  blobId: string
) {
  const part = /^(text|html)~([^~]+)$/u.exec(blobId);

  if (part) {
    const [, kind, id] = part;
    const html = kind === "html";
    const body = await readBodyPart(env, account, userId, id, html);

    return body === null
      ? null
      : {
          body,
          type: html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
          mutable: isStoredDraftId(id),
        };
  }

  const draft = /^draft~(.+)$/u.exec(blobId);

  if (draft) {
    const body = await draftEml(env, account, userId, draft[1]);

    return body ? { body, type: "message/rfc822", mutable: true } : null;
  }

  const upload = UPLOAD_BLOB.exec(blobId);
  const raw = /^raw~([^~]+)$/u.exec(blobId);
  const attachment = ATTACHMENT_BLOB.exec(blobId);
  let key: string | null | undefined;

  if (upload) {
    key = await loadComposerUpload({
      env,
      mailboxId: account.id,
      userId,
      uploadId: upload[1],
    }).then(
      (found) => found.r2Key,
      () => null
    );
  } else if (raw) {
    key = await mailboxStub(env, account.id).getRawMimeKey(raw[1]);
  } else if (attachment) {
    key = (
      await mailboxStub(env, account.id).getAttachment(
        attachment[1],
        attachment[2]
      )
    )?.r2Key;
  }

  const object = key ? await env.MAIL_STORAGE.get(key) : null;

  if (!object) return null;

  return {
    body: object.body,
    type:
      object.httpMetadata?.contentType ||
      (raw ? "message/rfc822" : "application/octet-stream"),
    mutable: false,
  };
}
