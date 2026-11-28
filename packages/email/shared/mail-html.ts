export function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

/** The HTML appended to a composed reply for a new recipient. */
export function quotedContextHtml(quote: string | null) {
  return quote
    ? `<blockquote><pre style="white-space:pre-wrap">${escapeHtml(quote)}</pre></blockquote>`
    : "";
}

export function safeLink(value: string) {
  try {
    const url = new URL(value);

    return ["http:", "https:", "mailto:"].includes(url.protocol);
  } catch {
    return false;
  }
}
