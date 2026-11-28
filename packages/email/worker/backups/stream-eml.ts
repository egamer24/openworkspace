import { attachmentHeaders, base64Lines, emlBody, emlHeaders } from "./eml";
import type { EmlInput } from "./eml";

type StreamAttachment = Omit<EmlInput["attachments"][number], "content"> & {
  open(): Promise<ReadableStream<Uint8Array>>;
};

const encoder = new TextEncoder();

// 57 input bytes make one 76-character MIME line. Flush whole lines in
// batches and retain the final short line until the source reaches EOF.
async function* encodedFile(file: StreamAttachment) {
  const buffer = new Uint8Array(57 * 512);
  let used = 0;

  for await (const chunk of await file.open()) {
    for (let offset = 0; offset < chunk.length;) {
      const n = Math.min(chunk.length - offset, buffer.length - used);
      buffer.set(chunk.subarray(offset, offset + n), used);
      used += n;
      offset += n;

      if (used === buffer.length) {
        yield encoder.encode(base64Lines(buffer));
        used = 0;
      }
    }
  }

  if (used) yield encoder.encode(base64Lines(buffer.subarray(0, used)));
}

export function streamEml(
  input: Omit<EmlInput, "attachments"> & { attachments: StreamAttachment[] }
) {
  async function* parts() {
    const headers = emlHeaders(input);
    const body = emlBody(input);

    if (!input.attachments.length) {
      yield encoder.encode(headers + body);

      return;
    }

    const boundary = `ow-mixed-${input.id}`;
    yield encoder.encode(
      `${headers}Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${body}\r\n`
    );

    for (const file of input.attachments) {
      yield encoder.encode(`--${boundary}\r\n${attachmentHeaders(file)}`);
      yield* encodedFile(file);
      yield encoder.encode("\r\n");
    }

    yield encoder.encode(`--${boundary}--\r\n`);
  }

  const chunks = parts();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await chunks.next();

      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await chunks.return(undefined);
    },
  });
}
