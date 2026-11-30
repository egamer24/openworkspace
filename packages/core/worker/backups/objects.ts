import type { BackupObjectInput, BackupRestoreObject } from "../modules";

/**
 * Backup objects as streams: a module's files go into the snapshot, and come
 * back from `import backup`, without the Worker holding a whole one (a
 * Drive's file can be larger than its 128 MB of memory).
 */

/** How an object is named: `<sha256>.<extension>`, as `import backup` reads it. */
export const OBJECT_NAME = /^([0-9a-f]{64})\.[a-z0-9]+$/u;

/** A restore request's JSON line, before its object; lines are small. */
export const MAX_RESTORE_LINE_BYTES = 1024 * 1024;

function hex(digest: ArrayBuffer) {
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

/**
 * Bytes already in memory, ready for `putObject`: their hash, for a module
 * that doesn't keep one.
 */
export async function backupObject(bytes: Uint8Array<ArrayBuffer>) {
  return {
    body: bytes,
    size: bytes.byteLength,
    sha256: hex(await crypto.subtle.digest("SHA-256", bytes)),
  } satisfies BackupObjectInput;
}

/** Thrown into a restored object's stream whose bytes aren't the ones named. */
export class BackupObjectMismatch extends Error {
  constructor() {
    super("The object does not match its name's sha256 and size");
    this.name = "BackupObjectMismatch";
  }
}

/**
 * `body` as a restore hands it to a module: of length `size`, and checked
 * against `sha256` as it passes. The last chunk is held back until the hash
 * is known, so a mismatch errors the stream before it is complete, and
 * nothing that needs all of it (R2's `put` of a known length, a read to the
 * end) can keep wrong bytes. `mismatch()` says whether that happened.
 */
export function verifiedObject(
  body: ReadableStream<Uint8Array>,
  size: number,
  sha256: string
) {
  // SAFETY: Workers' crypto has DigestStream (workers-runtime.d.ts); the
  // Node types merged in here declare `crypto` without it.
  const { DigestStream: Digest } = crypto as Crypto & {
    DigestStream: typeof DigestStream;
  };

  const digest = new Digest("SHA-256");
  const hasher = digest.getWriter();
  let held: Uint8Array | null = null;
  let received = 0;
  let mismatched = false;

  const fail = () => {
    mismatched = true;

    return new BackupObjectMismatch();
  };

  const check = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      received += chunk.byteLength;

      if (received > size) throw fail();
      await hasher.write(chunk);

      if (held) controller.enqueue(held);
      held = chunk;
    },
    async flush(controller) {
      await hasher.close();

      if (received !== size || hex(await digest.digest) !== sha256) {
        throw fail();
      }

      if (held) controller.enqueue(held);
    },
  });

  const object: BackupRestoreObject = {
    body: body.pipeThrough(check).pipeThrough(new FixedLengthStream(size)),
    size,
    sha256,
  };

  return { object, mismatch: () => mismatched };
}

/**
 * A restore request's body split at its first newline: the JSON line's
 * bytes, and the rest (the object) as a stream, or null when the body ends
 * there. Null for a line longer than MAX_RESTORE_LINE_BYTES.
 */
export async function splitRestoreBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a stream is read one chunk after another
    const { done, value } = await reader.read();
    const newline = done ? -1 : value.indexOf(10);
    const kept = done || newline === -1 ? value : value.subarray(0, newline);

    if (kept) {
      chunks.push(kept);
      length += kept.byteLength;
    }

    if (length > MAX_RESTORE_LINE_BYTES) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the read ends here
      await reader.cancel();

      return null;
    }

    if (!done && newline === -1) continue;
    const line = new Uint8Array(length);
    let offset = 0;

    for (const chunk of chunks) {
      line.set(chunk, offset);
      offset += chunk.byteLength;
    }

    if (done) return { line, rest: null };

    const head = value.subarray(newline + 1);

    const rest = new ReadableStream<Uint8Array>({
      start(controller) {
        if (head.byteLength) controller.enqueue(head);
      },
      async pull(controller) {
        const next = await reader.read();

        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      cancel: (reason) => reader.cancel(reason),
    });

    return { line, rest };
  }
}
