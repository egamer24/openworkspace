import {
  LINKED_ATTACHMENT_TEXT_PREFIX,
  linkedAttachmentTextToken,
} from "../../shared/mail";
import { escapeHtml, quotedContextHtml } from "../../shared/mail-html";
import type { StoredAttachment } from "../mailbox/model";
import type { Email } from "../mailbox/schema";
import { forwardDownloads } from "./forward-downloads";

const MAX_CONTEXT_CHARACTERS = 24_000;

type ContentSource = Pick<
  Email,
  | "fromJson"
  | "toJson"
  | "ccJson"
  | "subject"
  | "timelineAt"
  | "direction"
  | "bodyText"
  | "quotedText"
  | "preview"
  | "bodyHtmlR2Key"
  | "requestFingerprint"
>;

function displayAddress(email: ContentSource) {
  const from = email.fromJson[0];

  if (!from) return "Unknown sender";

  return from.name ? `${from.name} <${from.address}>` : from.address;
}

function sourceBody(email: ContentSource) {
  return messageText(email).trim() || email.preview.trim() || "No text body";
}

function metadataLines(email: ContentSource) {
  return [
    `From: ${displayAddress(email)}`,
    `Date: ${email.timelineAt.toISOString()}`,
    `Subject: ${email.subject}`,
    ...(email.toJson.length
      ? [`To: ${email.toJson.map((item) => item.address).join(", ")}`]
      : []),
    ...(email.ccJson.length
      ? [`Cc: ${email.ccJson.map((item) => item.address).join(", ")}`]
      : []),
  ];
}

export function contextForNewRecipient(email: ContentSource) {
  const body = sourceBody(email);

  const context =
    body.length > MAX_CONTEXT_CHARACTERS
      ? `${body.slice(0, MAX_CONTEXT_CHARACTERS).trimEnd()}\n[Context truncated]`
      : body;

  return [...metadataLines(email), "", context].join("\n");
}

export function selectedForwardFiles(
  files: StoredAttachment[],
  selection?: readonly string[] | null
) {
  if (!selection) return files;
  const selected = new Set(selection);

  return files.filter((file) => selected.has(file.id));
}

export async function appendForwardedMessage(
  bucket: R2Bucket,
  bodyText: string,
  bodyHtml: string | undefined,
  forwarded: (ContentSource & Pick<Email, "attachmentsJson">) | null,
  selected: ReadonlyMap<string, string>
) {
  if (!forwarded) return { bodyText, bodyHtml };
  const originalText = sourceBody(forwarded);
  let text = originalText;
  let html = "";

  const stored = forwarded.bodyHtmlR2Key
    ? await bucket.get(forwarded.bodyHtmlR2Key)
    : null;

  if (forwarded.bodyHtmlR2Key && !stored) {
    throw new Error("Could not load the forwarded message HTML");
  }

  if (stored) {
    const { forwardHtmlContent } = await import("./forward-html");
    const rich = forwardHtmlContent(await stored.text(), originalText);

    if (rich) {
      text = rich.text;
      html = rich.html + quotedContextHtml(separateHtmlQuote(forwarded));
    }
  }

  ({ text, html } = await forwardDownloads(
    text,
    html,
    forwarded.attachmentsJson,
    selected
  ));

  const metadata = metadataLines(forwarded);
  const quoted = ["Forwarded message", ...metadata, "", text].join("\n");
  const note = bodyText.trimEnd();
  const nextText = note ? `${note}\n\n${quoted}` : quoted;

  if (!bodyHtml && !html) return { bodyText: nextText, bodyHtml: undefined };

  const headings = metadata
    .map((line) => `<div>${escapeHtml(line)}</div>`)
    .join("");

  const pre = (value: string) =>
    `<pre style="white-space:pre-wrap">${escapeHtml(value)}</pre>`;

  if (!html) {
    html = pre(text);

    // A plain-text original may contain a file marker in its quoted HTML alternative too.
    for (const id of selected.values()) {
      html = html.replaceAll(
        linkedAttachmentTextToken(id),
        `<span data-linked-attachment="${id}"></span>`
      );
    }
  }

  const section = `<section data-forwarded-message><strong>Forwarded message</strong>${headings}${html}</section>`;

  return {
    bodyText: nextText,
    bodyHtml: (bodyHtml ?? (note ? pre(note) : "")) + section,
  };
}

export function textWithQuotedContext(
  bodyText: string,
  quotedText: string | null
) {
  if (!quotedText) return bodyText;

  const quote = quotedText
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

  return `${bodyText.trimEnd()}${bodyText.trimEnd() ? "\n\n" : ""}${quote}`;
}

/**
 * A stored message's whole text, as received or sent: the parser keeps an
 * incoming message's text after its first quote apart (`quotedText`), and
 * a sent one quotes what it answers below the person's own text.
 */
export function messageText(
  email: Pick<Email, "direction" | "bodyText" | "quotedText">
) {
  const bodyText = email.bodyText ?? "";

  if (email.direction === "outgoing") {
    return textWithQuotedContext(bodyText, email.quotedText);
  }

  // The parser trims both parts: the quote goes back a blank line below.
  return [bodyText, email.quotedText].filter(Boolean).join("\n\n");
}

/** A locally composed message keeps its quote apart. Imported MIME already includes it in its HTML. */
export function separateHtmlQuote(message: {
  requestFingerprint?: string | null;
  quotedText?: string | null;
}) {
  return message.requestFingerprint ? (message.quotedText ?? null) : null;
}

export async function externalizeLinkedInlineImages(
  bodyHtml: string,
  attachments: {
    id: string;
    disposition: "attachment" | "inline";
    contentId: string | null;
    filename: string;
    downloadUrl: string;
  }[]
) {
  const placedIds = new Set<string>();

  const images = new Map(
    attachments.flatMap((file) =>
      file.disposition === "inline" && file.contentId
        ? [[file.contentId, file] as const]
        : []
    )
  );

  if (!images.size) return { html: bodyHtml, placedIds };

  const rewritten = new HTMLRewriter()
    .on("img[src]", {
      element(element) {
        const src = element.getAttribute("src")?.trim();

        if (!src || !/^cid:/iu.test(src)) return;
        const file = images.get(src.slice(4));

        if (!file) return;
        element.replace(
          `<a href="${escapeHtml(file.downloadUrl)}">${escapeHtml(file.filename)}</a>`,
          { html: true }
        );
        placedIds.add(file.id);
      },
    })
    .transform(new Response(bodyHtml));

  return { html: await rewritten.text(), placedIds };
}

type PositionedLinkedAttachment = {
  uploadId: string | null;
  filename: string;
  downloadUrl: string | null;
};

function escapeRegExp(value: string) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

const unresolvedLinkedAttachmentText = new RegExp(
  `\\[\\[${escapeRegExp(LINKED_ATTACHMENT_TEXT_PREFIX)}[^\\]]+\\]\\]`,
  "gu"
);

// oxlint-disable-next-line prefer-regex-literals -- the pattern is built with escaped backslashes in a template
const unresolvedLinkedAttachmentHtml = new RegExp(
  `<span(?=[^>]*\\bdata-linked-attachment=(["'])[^"']*\\1)[^>]*>[\\s\\S]*?<\\/span>`,
  "giu"
);

function linkedAttachmentHtml(filename: string, downloadUrl: string) {
  return [
    '<span data-linked-attachment-card style="display:block;margin:12px 0">',
    `<a href="${escapeHtml(downloadUrl)}" style="display:inline-block;box-sizing:border-box;max-width:100%;padding:10px 12px;border:1px solid #dadce0;border-radius:8px;color:#1967d2;text-decoration:none;font-family:Arial,sans-serif">`,
    `<strong style="color:#202124">${escapeHtml(filename)}</strong>`,
    '<span style="margin-left:8px;font-size:12px;color:#5f6368">Download file · link expires in 30 days</span>',
    "</a>",
    "</span>",
  ].join("");
}

/**
 * Download URLs only exist once the outgoing message has an id and token.
 * Composer nodes therefore carry an upload-id placeholder that is resolved
 * here, while preserving the position chosen in the editor.
 */
export function resolveLinkedAttachmentPlaceholders(input: {
  bodyText: string;
  bodyHtml: string | undefined;
  attachments: PositionedLinkedAttachment[];
}) {
  let { bodyText } = input;
  let { bodyHtml } = input;
  const textPlacedUploadIds = new Set<string>();
  const htmlPlacedUploadIds = new Set<string>();

  for (const attachment of input.attachments) {
    if (!attachment.uploadId) continue;
    const textToken = linkedAttachmentTextToken(attachment.uploadId);

    if (bodyText.includes(textToken)) {
      bodyText = bodyText.replaceAll(
        textToken,
        attachment.downloadUrl
          ? `${attachment.filename}: ${attachment.downloadUrl}`
          : ""
      );

      if (attachment.downloadUrl) {
        textPlacedUploadIds.add(attachment.uploadId);
      }
    }

    if (!bodyHtml) continue;

    const marker = escapeRegExp(attachment.uploadId);

    const placeholder = new RegExp(
      `<span(?=[^>]*\\bdata-linked-attachment=(["'])${marker}\\1)[^>]*>[\\s\\S]*?<\\/span>`,
      "giu"
    );

    let matched = false;
    bodyHtml = bodyHtml.replaceAll(placeholder, () => {
      matched = true;

      return attachment.downloadUrl
        ? linkedAttachmentHtml(attachment.filename, attachment.downloadUrl)
        : "";
    });

    if (matched && attachment.downloadUrl) {
      htmlPlacedUploadIds.add(attachment.uploadId);
    }
  }

  bodyText = bodyText.replaceAll(unresolvedLinkedAttachmentText, "");

  if (bodyHtml) {
    bodyHtml = bodyHtml.replaceAll(unresolvedLinkedAttachmentHtml, "");
  }

  return {
    bodyText: bodyText.replaceAll(/\n{3,}/gu, "\n\n"),
    bodyHtml,
    textPlacedUploadIds,
    htmlPlacedUploadIds,
  };
}
