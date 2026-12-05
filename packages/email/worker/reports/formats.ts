/*
 * The files reports come in: gzip (TLS-RPT, and DMARC from Microsoft and
 * others), zip (DMARC from Google and others) or plain. Anyone can send one,
 * so every expansion stops at `MAX_REPORT_BYTES`: a small zip can hold
 * gigabytes.
 */

/** The most a report expands to; real ones are kilobytes. */
export const MAX_REPORT_BYTES = 5 * 1024 * 1024;

/** `bytes` decompressed as `format`, or null when it doesn't decompress or expands past the limit. */
async function inflate(bytes: Uint8Array, format: CompressionFormat) {
  const reader = new Blob([new Uint8Array(bytes)])
    .stream()
    .pipeThrough(new DecompressionStream(format))
    .getReader();

  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one chunk after the other
      const { done, value } = await reader.read();

      if (done) break;
      size += value.byteLength;

      if (size > MAX_REPORT_BYTES) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- stops at the first chunk past the limit
        await reader.cancel();

        return null;
      }

      chunks.push(value);
    }
  } catch {
    return null;
  }

  const out = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}

const ZIP_END = 0x06_05_4b_50;
const ZIP_ENTRY = 0x02_01_4b_50;
const ZIP_LOCAL = 0x04_03_4b_50;

/**
 * The first file of a zip archive, by its central directory, still
 * compressed; null for anything else, or a zip64 one.
 */
function firstZipEntry(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const u16 = (at: number) =>
    at + 2 <= bytes.byteLength ? view.getUint16(at, true) : null;

  const u32 = (at: number) =>
    at + 4 <= bytes.byteLength ? view.getUint32(at, true) : null;

  // The end record is last, after a comment of up to 65535 bytes.
  let end = -1;

  for (
    let at = bytes.byteLength - 22;
    at >= Math.max(0, bytes.byteLength - 22 - 0xff_ff);
    at -= 1
  ) {
    if (u32(at) === ZIP_END) {
      end = at;
      break;
    }
  }

  if (end < 0) return null;
  const directory = u32(end + 16);

  if (directory === null || u32(directory) !== ZIP_ENTRY) return null;

  const method = u16(directory + 10);
  const compressedSize = u32(directory + 20);
  const local = u32(directory + 42);

  if (
    method === null ||
    compressedSize === null ||
    local === null ||
    compressedSize === 0xff_ff_ff_ff ||
    local === 0xff_ff_ff_ff ||
    u32(local) !== ZIP_LOCAL
  ) {
    return null;
  }

  const nameLength = u16(local + 26);
  const extraLength = u16(local + 28);

  if (nameLength === null || extraLength === null) return null;
  const start = local + 30 + nameLength + extraLength;

  if (start + compressedSize > bytes.byteLength) return null;

  return { method, data: bytes.subarray(start, start + compressedSize) };
}

/**
 * A report attachment's contents, by what its bytes are rather than what
 * it says it is: zip, gzip, or as it came. Null when it can't be read or
 * expands past the limit.
 */
export async function reportBytes(bytes: Uint8Array) {
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return inflate(bytes, "gzip");

  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    return bytes.byteLength <= MAX_REPORT_BYTES ? bytes : null;
  }

  const entry = firstZipEntry(bytes);

  // Stored, or deflated: what zips of reports use.
  if (entry?.method === 0) {
    return entry.data.byteLength <= MAX_REPORT_BYTES ? entry.data : null;
  }

  return entry?.method === 8 ? await inflate(entry.data, "deflate-raw") : null;
}
