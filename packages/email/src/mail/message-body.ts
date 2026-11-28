import { createContext } from "react";

import type { MessageDetail } from "./types";
import { useSanitizedEmailHtml } from "./use-sanitized-email-html";

export const TranslationEnabled = createContext(false);

/** Incoming HTML keeps its isolated document. Composer HTML is safe in the app itself. */
export type MessageBodyContent = {
  format: "document" | "html" | "text";
  value: string;
};

export function useMessageBody(
  mailboxId: string | undefined,
  message: MessageDetail
) {
  const html = useSanitizedEmailHtml(mailboxId ?? "", message);

  let body: MessageBodyContent = {
    format: "text",
    value:
      message.bodyText ||
      (message.quotedText && !message.bodyHtml
        ? "No new text"
        : message.preview || "No text body"),
  };

  if (
    mailboxId &&
    message.direction === "incoming" &&
    html.data?.renderAsHtml
  ) {
    body = { format: "document", value: html.data.srcDoc };
  } else if (
    mailboxId &&
    message.direction === "outgoing" &&
    html.data?.composerHtml
  ) {
    body = { format: "html", value: html.data.composerHtml };
  }

  return {
    body,
    quoteInBody: Boolean(
      message.quotedText &&
      !message.hasSeparateHtmlQuote &&
      body.format !== "text" &&
      html.data?.hasHtmlQuote
    ),
    ready: !(mailboxId && message.bodyHtml && html.isPending),
  };
}
