import { quotedContextHtml } from "../../shared/mail-html";
import type { JsonObject } from "./method-core";

const encoder = new TextEncoder();

type BodyOptions = {
  properties?: string[] | null;
  fetchTextBodyValues?: boolean | null;
  fetchHTMLBodyValues?: boolean | null;
  fetchAllBodyValues?: boolean | null;
  maxBodyValueBytes?: number | null;
};

function bodyValue(value: string, size: number, maxBytes: number) {
  // encodeInto stops before a partial UTF-8 code point.
  const end =
    maxBytes && maxBytes < size
      ? encoder.encodeInto(value, new Uint8Array(maxBytes)).read
      : value.length;

  return {
    value: value.slice(0, end),
    isEncodingProblem: false,
    isTruncated: end < value.length,
  };
}

type HtmlPart = { size: number; bodyValue?: ReturnType<typeof bodyValue> };

function wantsHtmlValue(options: BodyOptions) {
  return (
    (!options.properties || options.properties.includes("bodyValues")) &&
    (options.fetchHTMLBodyValues || options.fetchAllBodyValues)
  );
}

export function draftHtmlPart(html: string | null, options: BodyOptions) {
  if (!html) return null;
  const size = encoder.encode(html).byteLength;

  return wantsHtmlValue(options)
    ? { size, bodyValue: bodyValue(html, size, options.maxBodyValueBytes ?? 0) }
    : { size };
}

export async function storedHtmlPart(
  bucket: R2Bucket,
  key: string,
  options: BodyOptions,
  quote: string | null
) {
  const suffix = quotedContextHtml(quote);
  const suffixBytes = encoder.encode(suffix).byteLength;

  if (!wantsHtmlValue(options)) {
    const needsSize =
      !options.properties ||
      options.properties.includes("htmlBody") ||
      options.properties.includes("bodyStructure");

    const object = needsSize ? await bucket.head(key) : null;

    return { size: object ? object.size + suffixBytes : 0 };
  }

  const limit = options.maxBodyValueBytes ?? 0;

  const object = await bucket.get(
    key,
    limit ? { range: { offset: 0, length: limit } } : undefined
  );

  if (!object) return null;
  const size = object.size + suffixBytes;
  const isTruncated = limit > 0 && limit < size;

  // A range may end midway through a UTF-8 character. Leave those trailing bytes in the decoder.
  let value = new TextDecoder().decode(await object.arrayBuffer(), {
    stream: limit > 0 && limit < object.size,
  });

  if (suffix && (!limit || limit > object.size)) {
    value += bodyValue(
      suffix,
      suffixBytes,
      limit ? limit - object.size : 0
    ).value;
  }

  return { size, bodyValue: { value, isTruncated, isEncodingProblem: false } };
}

/** Both Email/get representations refer to the same parts in the MIME tree, body lists and values. */
export function emailBody(
  id: string,
  text: string,
  html: HtmlPart | null,
  attachments: JsonObject[],
  options: BodyOptions
) {
  const part = (partId: string, type: string, size: number) => ({
    partId,
    blobId: `${partId}~${id}`,
    type,
    size,
    name: null,
    charset: "utf-8",
    disposition: null,
    cid: null,
  });

  const plainPart = part("text", "text/plain", encoder.encode(text).byteLength);
  const htmlPart = html && part("html", "text/html", html.size);

  const content: JsonObject = htmlPart
    ? {
        partId: null,
        type: "multipart/alternative",
        subParts: [plainPart, htmlPart],
      }
    : plainPart;

  const bodyValues: Record<string, ReturnType<typeof bodyValue>> = {};

  if (!options.properties || options.properties.includes("bodyValues")) {
    const max = options.maxBodyValueBytes ?? 0;

    if (
      options.fetchAllBodyValues ||
      options.fetchTextBodyValues ||
      (!html && options.fetchHTMLBodyValues)
    ) {
      bodyValues.text = bodyValue(text, plainPart.size, max);
    }

    if (html?.bodyValue) bodyValues.html = html.bodyValue;
  }

  return {
    attachments,
    textBody: [plainPart],
    htmlBody: [htmlPart ?? plainPart],
    bodyValues,
    bodyStructure: attachments.length
      ? {
          partId: null,
          type: "multipart/mixed",
          subParts: [content, ...attachments],
        }
      : content,
  };
}
