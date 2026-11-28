import { compile } from "html-to-text";

import { linkedAttachmentTextToken } from "../../shared/mail";

/** Drafts keep upload markers for sending. Readers see the filenames in their place. */
export function readableDraftText(
  text: string | null | undefined,
  files: readonly { uploadId: string; filename: string }[] | undefined
) {
  let body = text ?? "";

  for (const file of files ?? []) {
    body = body.replaceAll(
      linkedAttachmentTextToken(file.uploadId),
      () => file.filename
    );
  }

  return body;
}

let convert: ReturnType<typeof compile> | undefined;

/** The authored text, including a readable alternative for HTML-only mail. */
export function plainBody(text?: string | null, html?: string | null) {
  if (text?.trim()) return text;

  if (!html) return "";

  convert ??= compile({
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "style", format: "skip" },
    ],
  });

  return convert(html);
}
