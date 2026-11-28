import sanitizeHtml from "sanitize-html";

import { escapeHtml, safeLink } from "../../shared/mail-html";

/** Preserve safe text formatting in the quoted HTML and link destinations in the plain alternative. */
export function forwardHtmlContent(sourceHtml: string, sourceText: string) {
  const links = new Map<string, string>();

  // Only the text layout and clickable links go into the forward. Original
  // inline images already travel as attachments, and remote resources stay out.
  const html = sanitizeHtml(sourceHtml, {
    allowedTags: [
      "a",
      "b",
      "blockquote",
      "br",
      "code",
      "div",
      "em",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "i",
      "li",
      "ol",
      "p",
      "pre",
      "s",
      "strong",
      "table",
      "tbody",
      "td",
      "tfoot",
      "th",
      "thead",
      "tr",
      "u",
      "ul",
    ],
    allowedAttributes: {
      a: ["href"],
      td: ["rowspan", "colspan"],
      th: ["rowspan", "colspan"],
    },
    nonTextTags: ["head", "script", "style", "textarea", "option", "noscript"],
    exclusiveFilter(frame) {
      if (frame.tag !== "a") return false;
      const href = frame.attribs.href?.trim();

      if (!href || !safeLink(href)) return "excludeTag";
      const label = frame.text.trim();

      if (label || !links.has(href)) links.set(href, label);

      // A linked image may be the entire button. Its destination still needs visible text.
      return !label;
    },
  });

  if (!links.size && !html.replaceAll(/<[^>]*>/gu, "").trim()) return null;
  const mentioned = new Set(sourceText.split(/\s+/u));

  const missing = [...links].flatMap(([href, label]) =>
    mentioned.has(href) ||
    mentioned.has(`[${href}]`) ||
    mentioned.has(`<${href}>`)
      ? []
      : [label && label !== href ? `${label}: ${href}` : href]
  );

  const imageLinks = [...links].flatMap(([href, label]) => {
    if (label) return [];
    const url = escapeHtml(href);

    return [`<div><a href="${url}">${url}</a></div>`];
  });

  return {
    html: html + imageLinks.join(""),
    text: [sourceText, ...missing].join("\n"),
  };
}
