import { linkedAttachmentTextToken } from "../../shared/mail";
import type { StoredAttachment } from "../mailbox/model";
import { storedDownloadUrls } from "./download-links";

type Reference = { placeholder: string | null; filename: string };

/** The quoted copy of a Workspace download must follow the file selection and the new message's expiry. */
export async function forwardDownloads(
  sourceText: string,
  sourceHtml: string,
  source: readonly StoredAttachment[],
  selected: ReadonlyMap<string, string>
) {
  let text = sourceText;
  let html = sourceHtml;

  const owned = new Map(
    source.flatMap((file) =>
      file.downloadTokenHash ? [[file.downloadTokenHash, file] as const] : []
    )
  );

  if (!owned.size) return { text, html };
  const references = new Map<string, Reference>();

  for (const { url, hash } of await storedDownloadUrls(text, html)) {
    const file = owned.get(hash);

    if (file) {
      references.set(url, {
        placeholder: selected.get(file.id) ?? null,
        filename: file.filename,
      });
    }
  }

  if (!references.size) return { text, html };

  const textMarker = (ref: Reference) =>
    ref.placeholder ? linkedAttachmentTextToken(ref.placeholder) : "";

  const htmlMarker = (ref: Reference) =>
    ref.placeholder
      ? `<span data-linked-attachment="${ref.placeholder}"></span>`
      : "";

  // Replace generated footers as a block so their old expiry and removed
  // filenames disappear. Footers belonging to other messages stay intact.
  const footer = (
    urls: string[],
    original: string,
    marker: (ref: Reference) => string
  ) => {
    const refs = urls.map((url) => references.get(url));

    if (!refs.length || refs.some((ref) => !ref)) return original;

    return refs
      .flatMap((ref) => (ref ? [marker(ref)] : []))
      .filter(Boolean)
      .join("\n");
  };

  text = text.replaceAll(
    /Attachments \(download links expire [\d-]+\):(?:\r?\n- [^\n]*)+/gu,
    (block) =>
      footer(
        block
          .split(/\r?\n/u)
          .slice(1)
          .map((line) => line.slice(line.lastIndexOf(": ") + 2)),
        block,
        textMarker
      )
  );
  html = html.replaceAll(
    /<p>Attachments \(download links expire [\d-]+\):<\/p>\s*<ul>.*?<\/ul>/gsu,
    (block) =>
      footer(
        [...block.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]),
        block,
        htmlMarker
      )
  );

  // forwardHtmlContent has sanitized these anchors. Replace the full card, including
  // its old caption, before resolving the forward's links alongside new uploads.
  html = html.replaceAll(
    /<a href="([^"]+)">[\s\S]*?<\/a>/gu,
    (anchor, url: string) => {
      const ref = references.get(url);

      if (!ref) return anchor;

      return htmlMarker(ref);
    }
  );

  for (const [url, ref] of references) {
    const marker = textMarker(ref);
    text = text
      .replaceAll(`${ref.filename}: ${url}`, () => marker)
      .replaceAll(url, () => marker);
    // HTML-only mail can also display a URL as plain text.
    html = html.replaceAll(
      /(^|>)([^<]+)/gu,
      (node, start: string, content: string) =>
        content.includes(url)
          ? start + content.replaceAll(url, () => htmlMarker(ref))
          : node
    );
  }

  return { text: text.trimEnd(), html };
}
