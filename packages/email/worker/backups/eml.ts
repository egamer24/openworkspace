import type { MailAddress } from "../mailbox/model";

/**
 * A small RFC 5322 / MIME writer for mail that has no stored raw MIME:
 * outgoing mail goes to Email Sending as structured fields. The same input
 * always gives the same bytes, so backup objects deduplicate by hash.
 */
export type EmlInput = {
  id: string;
  from: MailAddress[];
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  replyTo: MailAddress[];
  subject: string;
  date: Date;
  messageId: string | null;
  inReplyTo: string[];
  references: string[];
  /** Other headers, as given to Email Sending (e.g. Auto-Submitted). */
  headers?: Record<string, string>;
  text?: string;
  html?: string;
  attachments: {
    filename: string;
    type: string;
    disposition: "attachment" | "inline";
    contentId?: string;
    content: ArrayBuffer;
  }[];
};

const CRLF = "\r\n";
const encoder = new TextEncoder();
const ASCII = /^[ -~]*$/u;

/** One line: CR and LF never reach a header from stored values. */
function headerSafe(value: string) {
  return value.replaceAll(/[\r\n]+/gu, " ");
}

/** RFC 2047 encoded words, split on code points to stay under 75 characters. */
export function encodeHeaderWord(value: string) {
  const clean = headerSafe(value);

  if (ASCII.test(clean)) return clean;
  const words: string[] = [];
  let chunk = "";

  for (const character of clean) {
    if (encoder.encode(chunk + character).byteLength > 45) {
      words.push(chunk);
      chunk = "";
    }

    chunk += character;
  }

  if (chunk) words.push(chunk);

  return words
    .map((word) => `=?UTF-8?B?${encoder.encode(word).toBase64()}?=`)
    .join(`${CRLF} `);
}

function formatAddress({ address, name }: MailAddress) {
  if (!name) return headerSafe(address);

  const display = ASCII.test(name)
    ? `"${headerSafe(name).replaceAll(/["\\]/gu, String.raw`\$&`)}"`
    : encodeHeaderWord(name);

  return `${display} <${headerSafe(address)}>`;
}

export function base64Lines(bytes: Uint8Array) {
  return bytes.toBase64().replaceAll(/.{1,76}/gu, `$&${CRLF}`);
}

function textPart(contentType: string, value: string) {
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(encoder.encode(value)),
  ].join(CRLF);
}

function multipart(subtype: string, boundary: string, parts: string[]) {
  return [
    `Content-Type: multipart/${subtype}; boundary="${boundary}"`,
    "",
    ...parts.map((part) => `--${boundary}${CRLF}${part}`),
    `--${boundary}--`,
    "",
  ].join(CRLF);
}

export function attachmentHeaders(
  attachment: Omit<EmlInput["attachments"][number], "content">
) {
  const filename = encodeHeaderWord(attachment.filename).replaceAll('"', "'");

  const lines = [
    `Content-Type: ${headerSafe(attachment.type)}; name="${filename}"`,
    `Content-Disposition: ${attachment.disposition}; filename="${filename}"`,
  ];

  if (attachment.contentId) {
    const id = headerSafe(attachment.contentId).replaceAll(/^<|>$/gu, "");
    lines.push(`Content-ID: <${id}>`);
  }

  return [...lines, "Content-Transfer-Encoding: base64", "", ""].join(CRLF);
}

type EmlFields = Omit<EmlInput, "attachments">;

export function emlBody(input: EmlFields) {
  const bodies: string[] = [];

  if (input.text !== undefined) bodies.push(textPart("text/plain", input.text));

  if (input.html !== undefined) bodies.push(textPart("text/html", input.html));

  return bodies.length === 2
    ? multipart("alternative", `ow-alt-${input.id}`, bodies)
    : (bodies[0] ?? textPart("text/plain", ""));
}

export function emlHeaders(input: EmlFields) {
  const headers: string[] = [];

  const addresses = (name: string, list: MailAddress[]) => {
    if (list.length) {
      headers.push(`${name}: ${list.map(formatAddress).join(", ")}`);
    }
  };

  addresses("From", input.from);
  addresses("To", input.to);
  addresses("Cc", input.cc);
  addresses("Bcc", input.bcc);
  addresses("Reply-To", input.replyTo);
  headers.push(
    `Subject: ${encodeHeaderWord(input.subject)}`,
    `Date: ${input.date.toUTCString().replace("GMT", "+0000")}`
  );

  if (input.messageId) {
    headers.push(`Message-ID: ${headerSafe(input.messageId)}`);
  }

  if (input.inReplyTo.length) {
    headers.push(`In-Reply-To: ${headerSafe(input.inReplyTo.join(" "))}`);
  }

  if (input.references.length) {
    headers.push(`References: ${headerSafe(input.references.join(" "))}`);
  }

  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers.push(`${headerSafe(name)}: ${headerSafe(value)}`);
  }

  headers.push("MIME-Version: 1.0");

  return headers.join(CRLF) + CRLF;
}

export function serializeEml(input: EmlInput) {
  let body = emlBody(input);

  if (input.attachments.length) {
    body = multipart("mixed", `ow-mixed-${input.id}`, [
      body,
      ...input.attachments.map(
        (file) =>
          attachmentHeaders(file) + base64Lines(new Uint8Array(file.content))
      ),
    ]);
  }

  return encoder.encode(emlHeaders(input) + body);
}
