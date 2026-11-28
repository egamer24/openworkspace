import { format } from "date-fns";

import { escapeHtml, quotedContextHtml } from "../../shared/mail-html";
import type { MessageBodyContent } from "./message-body";
import type { MessageDetail } from "./types";

/**
 * Prints one message through a throwaway iframe: a plain header block, then the
 * same sanitized body or text the reader displays.
 */
export function printMessage(message: MessageDetail, body: MessageBodyContent) {
  const rows = [
    [
      "From",
      message.fromName
        ? `${message.fromName} <${message.fromAddress}>`
        : message.fromAddress,
    ],
    ["To", message.toAddresses.join(", ")],
    ...(message.ccAddresses.length
      ? [["Cc", message.ccAddresses.join(", ")]]
      : []),
    [
      "Date",
      format(new Date(message.timelineAt), "EEEE, MMMM d, yyyy 'at' HH:mm"),
    ],
  ];

  const header = `
    <h1 style="font:600 20px/1.3 system-ui,sans-serif;margin:0 0 12px">${escapeHtml(message.subject || "(no subject)")}</h1>
    <table style="font:13px/1.5 system-ui,sans-serif;color:#444;border-collapse:collapse;margin-bottom:16px">
      ${rows.map(([label, value]) => `<tr><td style="padding-right:12px;color:#888">${label}</td><td>${escapeHtml(value ?? "")}</td></tr>`).join("")}
    </table>
    <hr style="border:0;border-top:1px solid #ddd;margin:0 0 16px">`;

  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.style.cssText =
    "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(frame);
  const document_ = frame.contentDocument;

  if (!document_) {
    frame.remove();

    return;
  }

  document_.open();
  document_.write(
    body.format === "document"
      ? body.value
      : "<!doctype html><html><head><meta charset=utf-8></head><body></body></html>"
  );

  if (body.format === "html") {
    document_.body.innerHTML =
      body.value +
      quotedContextHtml(
        message.hasSeparateHtmlQuote ? message.quotedText : null
      );
  }

  if (body.format === "text") {
    const pre = document_.createElement("pre");
    pre.style.cssText =
      "font:14px/1.6 system-ui,sans-serif;white-space:pre-wrap;margin:0";
    pre.textContent = message.quotedText
      ? [message.bodyText && body.value, message.quotedText]
          .filter(Boolean)
          .join("\n\n")
      : body.value;
    document_.body.appendChild(pre);
  }

  document_.title = message.subject;
  document_.body.style.margin = "24px";
  document_.body.insertAdjacentHTML("afterbegin", header);
  document_.close();
  const cleanup = () => window.setTimeout(() => frame.remove(), 1000);
  frame.contentWindow?.addEventListener("afterprint", cleanup, { once: true });
  // Let images in the copied body settle before the print dialog snapshots it.
  window.setTimeout(() => {
    frame.contentWindow?.focus();
    frame.contentWindow?.print();
  }, 250);
}
