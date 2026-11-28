import { hashToken, randomToken } from "@open-workspace/core/module";

import { escapeHtml } from "../../shared/mail-html";
import type { StoredAttachment } from "../mailbox/model";
import type { Email } from "../mailbox/schema";
import { messagePrefix } from "./storage-keys";

const TTL = 30 * 24 * 60 * 60 * 1000;

export const downloadExpiry = (now: Date) => new Date(now.getTime() + TTL);

export async function issueDownloadLink(
  origin: string,
  mailboxId: string,
  messageId: string,
  fileId: string,
  expires: Date
) {
  const token = `${mailboxId}.${messageId}.${fileId}.${randomToken()}`;

  return {
    downloadTokenHash: await hashToken(token),
    downloadExpiresAt: expires.getTime(),
    downloadUrl: new URL(
      `/api/downloads/mail/${encodeURIComponent(token)}`,
      origin
    ).href,
  };
}

// Match only URLs for the stored attachment capability. Quoted or forwarded
// links belonging to other messages must survive an explicit resend.
const downloadUrl =
  /https?:\/\/[^\s"'<>/]+\/api\/downloads\/mail\/([\w-]+\.[\w-]+\.[\w-]+\.[\w-]+)/gu;

export function storedDownloadUrls(...parts: string[]) {
  const tokens = new Map<string, string>();

  for (const match of parts.join("\n").matchAll(downloadUrl)) {
    tokens.set(match[0], match[1]);
  }

  return Promise.all(
    [...tokens].map(async ([url, token]) => ({
      url,
      hash: await hashToken(token),
    }))
  );
}

export async function refreshDownloadLinks(
  env: Env,
  mailboxId: string,
  email: Email,
  origin: string
) {
  const now = new Date();

  const expired = email.attachmentsJson.filter(
    (file) =>
      file.delivery === "download_link" &&
      (!file.downloadExpiresAt || file.downloadExpiresAt <= now.getTime())
  );

  if (!expired.length) return null;
  const expires = downloadExpiry(now);

  const fresh = await Promise.all(
    expired.map(async (file) => ({
      file,
      ...(await issueDownloadLink(
        origin,
        mailboxId,
        email.id,
        file.id,
        expires
      )),
    }))
  );

  let text = email.bodyText ?? "";

  const storedHtml = email.bodyHtmlR2Key
    ? await env.MAIL_STORAGE.get(email.bodyHtmlR2Key)
    : null;

  if (email.bodyHtmlR2Key && !storedHtml) {
    throw new Error("Message HTML is missing");
  }

  let html = await storedHtml?.text();
  const urls = await storedDownloadUrls(text, html ?? "");

  const replacements = new Map<
    string,
    Pick<StoredAttachment, "downloadExpiresAt" | "downloadTokenHash">
  >();

  for (const {
    file,
    downloadUrl: next,
    downloadExpiresAt,
    downloadTokenHash,
  } of fresh) {
    const old = urls.filter((item) => item.hash === file.downloadTokenHash);
    let inText = false;
    let inHtml = false;

    for (const { url } of old) {
      inText ||= text.includes(url);
      inHtml ||= Boolean(html?.includes(url));
      text = text.replaceAll(url, next);
      html = html?.replaceAll(url, next);
    }

    if (!inText) text += `\n\n${file.filename}: ${next}`;

    if (html && !inHtml) {
      html += `<p><a href="${escapeHtml(next)}">${escapeHtml(file.filename)}</a></p>`;
    }

    replacements.set(file.id, { downloadExpiresAt, downloadTokenHash });
  }

  const label = `Attachments (download links expire ${expires.toISOString().slice(0, 10)}):`;

  const hasFreshLink = (block: string) =>
    fresh.some((link) => block.includes(link.downloadUrl));

  const updateLabel = (block: string, heading: string) =>
    hasFreshLink(block) ? block.replace(heading, label) : block;

  text = text.replaceAll(
    /(Attachments \(download links expire [\d-]+\):)(?:\r?\n- [^\n]*)+/gu,
    updateLabel
  );
  html = html?.replaceAll(
    /<p>(Attachments \(download links expire [\d-]+\):)<\/p><ul>.*?<\/ul>/gsu,
    updateLabel
  );

  const bodyHtmlR2Key = html
    ? `${messagePrefix(mailboxId, email.id)}attempts/${randomToken()}/body.html`
    : null;

  if (html && bodyHtmlR2Key) {
    await env.MAIL_STORAGE.put(bodyHtmlR2Key, html, {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
  }

  return { bodyText: text, bodyHtmlR2Key, replacements };
}
