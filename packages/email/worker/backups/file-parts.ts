/* oxlint-disable eslint/no-await-in-loop -- R2 file ranges are read and written in order with bounded memory. */
import { backupObject } from "@open-workspace/core/module";
import type {
  BackupRestoreItem,
  BackupSnapshot,
} from "@open-workspace/core/module";
import { z } from "zod";

import { MAX_COMPOSER_ATTACHMENT_BYTES } from "../../shared/mail";

export const PART_BYTES = 8 * 1024 * 1024;
const binary = { extension: "bin", contentType: "application/octet-stream" };
const objectName = z.string().regex(/^[0-9a-f]{64}\.bin$/u);

export const backupFile = z
  .object({
    size: z.number().int().positive().max(MAX_COMPOSER_ATTACHMENT_BYTES),
    parts: z
      .array(z.object({ object: objectName }))
      .min(1)
      .max(Math.ceil(MAX_COMPOSER_ATTACHMENT_BYTES / PART_BYTES)),
  })
  .refine(
    (file) => file.parts.length === Math.ceil(file.size / PART_BYTES),
    "Invalid file part count"
  );

export type BackupFile = z.infer<typeof backupFile>;

export const linkedAttachment = z.object({
  downloadTokenHash: z.string().nullable(),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(255),
  file: backupFile,
});

export type LinkedAttachment = z.infer<typeof linkedAttachment>;

/** Read an immutable mail object a range at a time, keeping each request within the restore limit. */
export async function backupFileParts(
  bucket: R2Bucket,
  key: string,
  snapshot: BackupSnapshot
) {
  const head = await bucket.head(key);

  if (!head || head.size < 1 || head.size > MAX_COMPOSER_ATTACHMENT_BYTES) {
    throw new Error("Attachment is missing or has an invalid size");
  }

  const parts: BackupFile["parts"] = [];

  for (let offset = 0; offset < head.size; offset += PART_BYTES) {
    const length = Math.min(PART_BYTES, head.size - offset);

    const range = await bucket.get(key, {
      range: { offset, length },
      onlyIf: { etagMatches: head.etag },
    });

    if (!range || !("body" in range)) {
      throw new Error("Attachment changed while backing up");
    }

    const bytes = new Uint8Array(await range.arrayBuffer());

    if (bytes.byteLength !== length) {
      throw new Error("Incomplete attachment range");
    }

    // The part's hash is only known once read: a range is one part in memory.
    parts.push({
      object: await snapshot.putObject(await backupObject(bytes), binary),
    });
  }

  return { size: head.size, parts };
}

// The composer's staging prefix expires in R2. A retry can upload the same part again.
function stagedPart(userId: string, object: string) {
  return `composer-uploads/backup-parts/${userId}/${object}`;
}

const partLine = z.object({
  kind: z.literal("backup-part"),
  object: objectName,
});

export async function stageBackupPart(
  bucket: R2Bucket,
  userId: string,
  { line, object }: BackupRestoreItem
) {
  const part = partLine.safeParse(line).data;

  if (!part) return null;

  if (!object || object.size > PART_BYTES) {
    return { status: "skipped", reason: "damaged" } as const;
  }

  // Core checked the stream against the part's name as R2 took it.
  await bucket.put(stagedPart(userId, part.object), object.body);

  return { status: "restored" } as const;
}

/** Reassemble authenticated uploads into one R2 object without buffering the file in the Worker. */
export async function restoreFileParts(
  bucket: R2Bucket,
  userId: string,
  key: string,
  file: BackupFile,
  options: R2PutOptions
) {
  const { readable, writable } = new FixedLengthStream(file.size);
  const writer = writable.getWriter();

  const copy = async () => {
    try {
      for (const [i, part] of file.parts.entries()) {
        const object = await bucket.get(stagedPart(userId, part.object));

        if (
          !object ||
          object.size !== Math.min(PART_BYTES, file.size - i * PART_BYTES)
        ) {
          throw new Error("Missing or incomplete backup attachment part");
        }

        for await (const bytes of object.body) await writer.write(bytes);
      }

      await writer.close();
    } catch (error) {
      await writer.abort(error);
      throw error;
    }
  };

  await Promise.all([bucket.put(key, readable, options), copy()]);
}
