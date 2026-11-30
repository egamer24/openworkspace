import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { z } from "zod";

/**
 * The largest object a restore request carries: Cloudflare's limit on a
 * request body on the Enterprise plan. A workspace on a plan that takes less
 * (100 MB on Free and Pro, 200 MB on Business) refuses a larger request, and
 * the line is reported as failed.
 */
const MAX_OBJECT_BYTES = 500 * 1000 * 1000;

const objectName = /^([0-9a-f]{64})\.[a-z0-9]+$/u;

type LinePlace = { sourceId: string; module: string; folder: string };

/** A request body read from disk as it is sent, so an object needn't fit in memory. */
export type RestoreBody = {
  size: number;
  stream: () => ReadableStream<Uint8Array>;
};

/** One line of a module's part, ready to send. */
export type BackupLine = LinePlace & {
  ordered: boolean;
  parts: string[];
  bytes: number;
  body: RestoreBody;
};

/** A line, or why it can't be sent. */
export type BackupItem =
  | BackupLine
  | (LinePlace & { skipped: string; detail?: string });

export function sha256(data: Uint8Array | string) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/** Every .jsonl file under `dir`, sorted. */
function lineFiles(dir: string) {
  return readdirSync(dir)
    .toSorted()
    .flatMap((entry) => {
      const path = join(dir, entry);

      if (!statSync(path).isDirectory()) {
        return entry.endsWith(".jsonl") ? [path] : [];
      }

      const nested: string[] = lineFiles(path);

      return nested;
    });
}

const partList = z.object({ parts: z.array(z.object({ object: z.string() })) });

const emailFiles = z.object({
  file: partList.optional(),
  attachments: z.array(z.object({ file: partList })).optional(),
});

const moduleLine = z.object({
  object: z.string().optional(),
  kind: z.string().optional(),
});

function* snapshotLines(snapshot: string) {
  const modules = readdirSync(snapshot)
    .toSorted()
    .filter((entry) => statSync(join(snapshot, entry)).isDirectory());

  for (const module of modules) {
    const root = join(snapshot, module);

    for (const file of lineFiles(root)) {
      const folder = dirname(relative(root, file)).split(sep).join("/");
      const lines = readFileSync(file, "utf-8").split("\n");

      for (const [index, text] of lines.entries()) {
        if (text.trim()) {
          yield { module, file: relative(root, file), folder, index, text };
        }
      }
    }
  }
}

function lineReferences(text: string, module: string) {
  const json: unknown = JSON.parse(text);
  const { object, kind } = moduleLine.parse(json);
  const files = module === "email" ? emailFiles.parse(json) : {};

  const parts = new Set(
    [
      ...(files.file?.parts ?? []),
      ...(files.attachments ?? []).flatMap(
        (attachment) => attachment.file.parts
      ),
    ].map((part) => part.object)
  );

  return { object, kind, parts };
}

function locateObject(dir: string, name: string) {
  const hash = objectName.exec(name)?.[1];
  const path = join(dir, name);

  if (!hash || !existsSync(path)) return { problem: "missing" };

  const { size } = statSync(path);

  if (size > MAX_OBJECT_BYTES) return { problem: "too large" };

  return { path, hash, size };
}

/** The file's SHA-256, read a MiB at a time. */
function fileSha256(path: string) {
  const hasher = new Bun.CryptoHasher("sha256");
  const buffer = new Uint8Array(1024 * 1024);
  const fd = openSync(path, "r");

  try {
    for (let read; (read = readSync(fd, buffer)) > 0;) {
      hasher.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }

  return hasher.digest("hex");
}

/**
 * An object's file under `dir`, its bytes checked against its name, or why
 * it can't be sent. The workspace checks them again as they arrive.
 */
function backupObject(dir: string, name: string) {
  const object = locateObject(dir, name);

  if (object.problem !== undefined) return object;

  if (fileSha256(object.path) !== object.hash) {
    return { problem: "damaged" };
  }

  return object;
}

/** A line, a newline and its object's file, as the restore route reads them. */
export function restoreBody(text: string, object?: string) {
  const line = new TextEncoder().encode(object ? `${text}\n` : text);

  if (!object) {
    return {
      size: line.byteLength,
      stream: () => new Blob([line]).stream(),
    } satisfies RestoreBody;
  }

  const file = Bun.file(object);

  return {
    size: line.byteLength + file.size,
    stream: () => {
      const reader = file.stream().getReader();

      return new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(line),
        async pull(controller) {
          const next = await reader.read();

          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
    },
  } satisfies RestoreBody;
}

/**
 * Each module's lines in a snapshot, in order, each with its object's file
 * in `../objects/`, checked against its hash.
 * @yields {BackupItem} Each line, or why it is skipped.
 */
export function* backupItems(
  snapshot: string,
  onInvalid?: ((message: string) => void) | null
) {
  const objects = join(snapshot, "..", "objects");

  for (const { module, file, folder, index, text } of snapshotLines(snapshot)) {
    // An unfinished snapshot may be recopied with a different line in this position.
    const lineHash = sha256(text);
    const sourceId = `${module}/${file}:${index + 1}:${lineHash}`;
    const base = { sourceId, module, folder };

    let refs: ReturnType<typeof lineReferences>;

    try {
      refs = lineReferences(text, module);
    } catch (error) {
      const message = `${module}/${file}:${index + 1}: invalid backup line`;

      if (onInvalid === undefined) throw new Error(message, { cause: error });
      onInvalid?.(message);
      yield { ...base, skipped: "damaged" };
      continue;
    }

    const parts: string[] = [];
    let partBytes = 0;
    let problem: string | undefined;
    let failedObject = refs.object;

    for (const part of refs.parts) {
      const partFile = backupObject(objects, part);
      problem = partFile.problem;

      if (!partFile.path || problem) {
        failedObject = part;
        break;
      }

      partBytes += partFile.size;
      parts.push(partFile.path);
    }

    const object = refs.object ? backupObject(objects, refs.object) : undefined;

    problem ??= object?.problem;

    if (problem) {
      yield {
        ...base,
        skipped: problem,
        detail: `${module}/${file}:${index + 1}: ${problem} object ${failedObject}`,
      };
      continue;
    }

    yield {
      ...base,
      parts,
      bytes:
        partBytes +
        Buffer.byteLength(text) +
        (object?.path ? 1 + object.size : 0),
      ordered: module !== "email" || refs.kind !== undefined,
      body: restoreBody(text, object?.path),
    };
  }
}

/** Check all local records before restore can create people, mailboxes or apps. */
export function inspectSnapshot(
  snapshot: string,
  expected: number | undefined,
  log: (line: string) => void
) {
  const counts = new Map<string, number>();
  let total = 0;
  let incomplete = false;

  for (const item of backupItems(snapshot, log)) {
    total++;

    const key =
      "skipped" in item
        ? `${item.module}: skipped (${item.skipped})`
        : `${item.module}/${item.folder}`;

    counts.set(key, (counts.get(key) ?? 0) + 1);

    if ("skipped" in item) {
      // One missing objects directory can affect every message in the snapshot.
      if (counts.get(key) === 1 && "detail" in item) log(item.detail);
      incomplete = true;
    }
  }

  if (expected !== undefined && total !== expected) {
    log(`Snapshot contains ${total} index records, expected ${expected}.`);
    incomplete = true;
  }

  return { counts, incomplete };
}
