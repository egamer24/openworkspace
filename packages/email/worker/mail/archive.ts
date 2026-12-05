import {
  inJsonList,
  createDb,
  insertRowSlices,
} from "@open-workspace/core/module";
import { and, asc, desc, eq, inArray, like, or, sql } from "drizzle-orm";
import { z } from "zod";

import { mailboxAddressSql } from "../db/mailboxes";
import { mailArchiveEntries, mailboxes } from "../db/schema";
import {
  ARCHIVE_STAGING_PREFIX,
  archiveObjectKey,
  archiveRetryDue,
  archiveStagingKey,
  sentEml,
} from "./archive-object";
import type { ArchiveDirection, SentMessage } from "./archive-object";
import { mailboxPrefix, objectMailboxId } from "./storage-keys";

/**
 * The optional write-once mail archive (`Email({ archive })`): every
 * received and sent message is copied as .eml to MAIL_ARCHIVE, a separate
 * bucket with a lock rule, and journaled in D1. Archiving never holds up or
 * fails mail: what can't be copied right away is retried hourly, and a copy
 * with nowhere else to come from is staged in MAIL_STORAGE first. The
 * reports read at tls-reports@ and dmarc-reports@ (worker/reports) aren't
 * anyone's mail and aren't archived.
 */

type Entry = typeof mailArchiveEntries.$inferSelect;

type Bytes = Uint8Array<ArrayBuffer>;

type NewEntry = {
  id: string;
  mailboxId: string;
  direction: ArchiveDirection;
  sourceKey: string | null;
  createdAt: Date;
};

const OPEN = ["pending", "failed"] as const;

/** Copies per cron run; about 4 subrequests each. */
const RETRY_BATCH = 100;

/**
 * A copy still failing this long after the message came or went is given
 * up (`abandoned`), so it can't hold the retries of newer ones back; it
 * stays listed under Administration → Mail archive with its error.
 */
const ABANDON_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** Staging listings an hourly pass goes through, 1,000 copies each. */
const STAGING_PAGES = 5;

/** The message is gone for good: retrying can't archive it. */
class ArchiveSourceGone extends Error {}

async function sha256Hex(bytes: Bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));

  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    ""
  );
}

/** Records messages to archive; idempotent. */
async function registerArchiveEntries(env: Env, entries: NewEntry[]) {
  const db = createDb(env.DB);
  const updatedAt = new Date();

  await Promise.all(
    insertRowSlices(mailArchiveEntries, entries).map((part) =>
      db
        .insert(mailArchiveEntries)
        .values(
          part.map((entry) => ({
            ...entry,
            archiveKey: archiveObjectKey(
              entry.direction,
              entry.id,
              entry.createdAt
            ),
            updatedAt,
          }))
        )
        .onConflictDoNothing()
    )
  );
}

/** Records one message; false when the archive is off or D1 refused. Never throws. */
async function recordEntry(env: Env, entry: NewEntry) {
  if (!env.MAIL_ARCHIVE) return false;

  try {
    await registerArchiveEntries(env, [entry]);

    return true;
  } catch (error) {
    // The hourly pass finds a staged copy without a row (adoptStaged).
    console.error(`Could not record ${entry.id} for the mail archive`, error);

    return false;
  }
}

/** Writes the object once; an object already there must be this one. */
async function writeArchive(
  bucket: R2Bucket,
  target: { archiveKey: string; mailboxId: string; direction: string },
  bytes: Bytes
) {
  const sha256 = await sha256Hex(bytes);

  const written = await bucket.put(target.archiveKey, bytes, {
    httpMetadata: { contentType: "message/rfc822" },
    customMetadata: {
      sha256,
      mailboxId: target.mailboxId,
      direction: target.direction,
    },
    sha256,
    onlyIf: { etagDoesNotMatch: "*" },
  });

  // Already there, e.g. an earlier try stored it before it could record so.
  if (!written) {
    const existing = await bucket.head(target.archiveKey);

    if (existing?.customMetadata?.sha256 !== sha256) {
      throw new Error(
        `${target.archiveKey} is already archived with different content`
      );
    }
  }

  return sha256;
}

async function storedBytes(env: Env, entry: Entry) {
  const object =
    entry.sourceKey && (await env.MAIL_STORAGE.get(entry.sourceKey));

  if (object) return new Uint8Array(await object.arrayBuffer());

  if (entry.direction === "outgoing") {
    // The send may still be writing its copy. No other attempt can attest to it.
    throw new Error("No saved copy for this send attempt");
  }

  throw new ArchiveSourceGone("The message is missing from mail storage");
}

/**
 * A retried copy's source under a mailbox that was deleted meanwhile: the
 * mailbox kept it only until it was archived or given up on
 * (mailbox-deletion.ts), so nothing else deletes it.
 */
async function deleteOrphanedSource(env: Env, sourceKey: string) {
  const owner = objectMailboxId(sourceKey);

  if (!owner) return;

  try {
    const [exists] = await createDb(env.DB)
      .select({ id: mailboxes.id })
      .from(mailboxes)
      .where(eq(mailboxes.id, owner))
      .limit(1);

    if (!exists) await env.MAIL_STORAGE.delete(sourceKey);
  } catch (error) {
    console.error(`Could not clean up ${sourceKey} for the archive`, error);
  }
}

/**
 * Copies one recorded message. Never throws: a failure is recorded for
 * Administration → Mail archive and retried. `load` defaults to the stored
 * copy.
 */
async function archiveEntry(env: Env, id: string, load?: () => Promise<Bytes>) {
  const bucket = env.MAIL_ARCHIVE;

  if (!bucket) return false;
  const db = createDb(env.DB);
  let createdAt: Date | null = null;
  let stagingKey: string | null = null;
  let mailboxSource: string | null = null;

  try {
    const [entry] = await db
      .select()
      .from(mailArchiveEntries)
      .where(eq(mailArchiveEntries.id, id))
      .limit(1);

    if (!entry) throw new Error("The message is not recorded for archiving");

    if (entry.status === "archived") return true;
    createdAt = entry.createdAt;

    if (entry.sourceKey?.startsWith(ARCHIVE_STAGING_PREFIX)) {
      stagingKey = entry.sourceKey;
    } else {
      mailboxSource = entry.sourceKey;
    }

    const bytes = await (load ? load() : storedBytes(env, entry));
    const sha256 = await writeArchive(bucket, entry, bytes);
    const now = new Date();

    await db
      .update(mailArchiveEntries)
      .set({
        status: "archived",
        sha256,
        size: bytes.byteLength,
        lastError: null,
        archivedAt: now,
        updatedAt: now,
      })
      .where(eq(mailArchiveEntries.id, id));

    if (entry.sourceKey?.startsWith(ARCHIVE_STAGING_PREFIX)) {
      await env.MAIL_STORAGE.delete(entry.sourceKey).catch(() => undefined);
    } else if (!load && entry.sourceKey) {
      await deleteOrphanedSource(env, entry.sourceKey);
    }

    return true;
  } catch (error) {
    const message = (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 500);

    console.error("Mail archive copy failed", id, message);

    const abandoned =
      error instanceof ArchiveSourceGone ||
      (createdAt !== null &&
        Date.now() - createdAt.getTime() >= ABANDON_AFTER_MS);

    // A staged copy given up on isn't kept, nor a deleted mailbox's copy,
    // which it kept only for the archive.
    if (abandoned && stagingKey) {
      await env.MAIL_STORAGE.delete(stagingKey).catch(() => undefined);
    } else if (abandoned && mailboxSource) {
      await deleteOrphanedSource(env, mailboxSource);
    }

    await db
      .update(mailArchiveEntries)
      .set({
        status: abandoned ? "abandoned" : "failed",
        attempts: sql`${mailArchiveEntries.attempts} + 1`,
        lastError: message,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(mailArchiveEntries.id, id),
          inArray(mailArchiveEntries.status, OPEN)
        )
      )
      .then(
        () => undefined,
        () => console.error("Could not record the archive failure", id)
      );

    return false;
  }
}

const stagedMetadata = z.object({
  mailboxId: z.string(),
  direction: z.enum(["incoming", "outgoing"]),
  createdAt: z.coerce.number(),
});

/**
 * Archives a message as it is received or sent. Never throws. A copy that
 * fails with nowhere to retry from (sent mail, or a message D1 couldn't
 * record) is staged in MAIL_STORAGE, where the hourly pass finds it.
 */
async function archiveNow(
  env: Env,
  entry: NewEntry,
  bytes: Bytes,
  recorded: boolean
) {
  const bucket = env.MAIL_ARCHIVE;

  if (!bucket) return;

  if (recorded) {
    if (await archiveEntry(env, entry.id, () => Promise.resolve(bytes))) {
      return;
    }

    if (entry.sourceKey) return;
  } else {
    // No row: archive it now, and stage it all the same, so the hourly pass
    // gives it its row (or retries the copy).
    try {
      const archiveKey = archiveObjectKey(
        entry.direction,
        entry.id,
        entry.createdAt
      );

      await writeArchive(bucket, { ...entry, archiveKey }, bytes);
    } catch (error) {
      console.error(`Mail archive copy of ${entry.id} failed`, error);
    }
  }

  const stagingKey = archiveStagingKey(entry.id);

  try {
    await env.MAIL_STORAGE.put(stagingKey, bytes, {
      httpMetadata: { contentType: "message/rfc822" },
      customMetadata: {
        mailboxId: entry.mailboxId,
        direction: entry.direction,
        createdAt: String(entry.createdAt.getTime()),
      },
    });

    if (recorded) {
      await createDb(env.DB)
        .update(mailArchiveEntries)
        .set({ sourceKey: stagingKey })
        .where(eq(mailArchiveEntries.id, entry.id));
    }
  } catch (error) {
    console.error(`Could not stage ${entry.id} for the mail archive`, error);
  }
}

/**
 * Received mail: recorded before the delivery is stored, so a retry finds
 * its raw copy and the purge keeps that copy until it's archived, then
 * copied. `store` stores it; only its errors reach the caller. Mail that
 * isn't stored (a forward's) has no `sourceKey` and no `store`: a copy
 * that fails is staged like sent mail.
 */
export async function receiveArchived(
  env: Env,
  delivery: {
    id: string;
    mailboxId: string;
    sourceKey: string | null;
    receivedAt: number;
  },
  raw: ArrayBuffer,
  store?: () => Promise<void>
) {
  const entry: NewEntry = {
    id: delivery.id,
    mailboxId: delivery.mailboxId,
    direction: "incoming",
    sourceKey: delivery.sourceKey,
    createdAt: new Date(delivery.receivedAt),
  };

  const recorded = await recordEntry(env, entry);
  await store?.();
  await archiveNow(env, entry, new Uint8Array(raw), recorded);
}

/**
 * Every message the workspace sends goes through here: it hands `message`
 * to Email Sending and keeps exactly that as sent, with the Message-ID it
 * got back (`sentEml`) and the time it was sent. A stored message keeps it
 * at `sent.rawKey` (its `rawMimeR2Key`, which backups, JMAP and the archive
 * read); the archive copies it too. The archive entry is recorded before
 * sending, so the hourly pass can retry from this attempt's saved bytes.
 * Keeping and archiving never fail the send. `sent.id` names one attempt.
 * `onSent` runs as soon as Email Sending took the message, before it is
 * kept and archived: a stored message records it was sent there, so the
 * copies don't widen the window in which it looks unsent.
 */
export async function sendArchived(
  env: Env,
  sent: { id: string; mailboxId: string; rawKey?: string },
  message: SentMessage,
  onSent?: (result: { messageId: string }) => void
) {
  const entry: NewEntry | null = env.MAIL_ARCHIVE
    ? {
        id: sent.id,
        mailboxId: sent.mailboxId,
        direction: "outgoing",
        sourceKey: sent.rawKey ?? null,
        createdAt: new Date(),
      }
    : null;

  const recorded = entry ? await recordEntry(env, entry) : false;
  let result: Awaited<ReturnType<Env["EMAIL"]["send"]>>;

  try {
    result = await env.EMAIL.send(message);
  } catch (error) {
    // No copy of this attempt will ever exist: the row would wait a week and
    // then show as a lost copy. A resend is an attempt of its own.
    if (recorded) {
      await createDb(env.DB)
        .delete(mailArchiveEntries)
        .where(eq(mailArchiveEntries.id, sent.id))
        .catch((cause: unknown) => {
          console.error(`Could not drop ${sent.id} from the archive`, cause);
        });
    }

    throw error;
  }

  onSent?.(result);

  if (!entry && !sent.rawKey) {
    return { ...result, rawKey: null, rawSize: null, sentAt: null };
  }

  const sentAt = entry?.createdAt ?? new Date();
  let bytes: Bytes;

  try {
    bytes = sentEml(
      { id: sent.id, date: sentAt, messageId: result.messageId },
      message
    );
  } catch (error) {
    console.error(`Could not keep sent message ${sent.id}`, error);

    return { ...result, rawKey: null, rawSize: null, sentAt: null };
  }

  let rawKey: string | null = null;

  if (sent.rawKey) {
    try {
      await env.MAIL_STORAGE.put(sent.rawKey, bytes, {
        httpMetadata: { contentType: "message/rfc822" },
      });
      rawKey = sent.rawKey;
    } catch (error) {
      console.error(`Could not keep sent message ${sent.id}`, error);
    }
  }

  if (entry) {
    try {
      await archiveNow(env, { ...entry, sourceKey: rawKey }, bytes, recorded);
    } catch (error) {
      console.error(`Could not archive sent message ${sent.id}`, error);
    }
  }

  // The MIME Date header is serialized with second precision.
  return {
    ...result,
    rawKey,
    rawSize: bytes.byteLength,
    sentAt: new Date(Math.floor(sentAt.getTime() / 1000) * 1000),
  };
}

/** Raw copies that must outlive object cleanup until they are archived. */
export async function keysAwaitingArchive(env: Env, keys: string[]) {
  if (!env.MAIL_ARCHIVE || !keys.length) return new Set<string>();
  const db = createDb(env.DB);

  const rows = await db
    .select({ key: mailArchiveEntries.sourceKey })
    .from(mailArchiveEntries)
    .where(
      and(
        inJsonList(mailArchiveEntries.sourceKey, keys),
        inArray(mailArchiveEntries.status, OPEN)
      )
    );

  return new Set(rows.flatMap((row) => (row.key ? [row.key] : [])));
}

/**
 * Tries now the open entries whose copy a mailbox keeps: its own, and a
 * list's archived from its member's copy. The raw copies that still
 * aren't archived, which its deletion keeps.
 */
export async function archiveMailboxNow(env: Env, mailboxId: string) {
  if (!env.MAIL_ARCHIVE) return new Set<string>();
  const db = createDb(env.DB);

  const kept = and(
    or(
      eq(mailArchiveEntries.mailboxId, mailboxId),
      like(mailArchiveEntries.sourceKey, `${mailboxPrefix(mailboxId)}%`)
    ),
    inArray(mailArchiveEntries.status, OPEN)
  );

  const open = await db
    .select({ id: mailArchiveEntries.id })
    .from(mailArchiveEntries)
    .where(kept);

  for (const { id } of open) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one message in memory at a time
    await archiveEntry(env, id);
  }

  const left = await db
    .select({ key: mailArchiveEntries.sourceKey })
    .from(mailArchiveEntries)
    .where(kept);

  return new Set(left.flatMap((row) => (row.key ? [row.key] : [])));
}

/**
 * Staged copies D1 has no row for, or a row that doesn't point at them yet:
 * a few listings of 1,000 a pass, looked up in D1 together.
 */
async function adoptStaged(env: Env) {
  const db = createDb(env.DB);
  let cursor: string | undefined;

  for (let page = 0; page < STAGING_PAGES; page += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- R2 lists one page at a time
    const listing = await env.MAIL_STORAGE.list({
      prefix: ARCHIVE_STAGING_PREFIX,
      cursor,
      include: ["customMetadata"],
    });

    const staged = listing.objects.flatMap((object) => {
      const metadata = stagedMetadata.safeParse(object.customMetadata);

      return metadata.success
        ? [
            {
              key: object.key,
              id: object.key.slice(
                ARCHIVE_STAGING_PREFIX.length,
                -".eml".length
              ),
              ...metadata.data,
            },
          ]
        : [];
    });

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const rows = await db
      .select({
        id: mailArchiveEntries.id,
        status: mailArchiveEntries.status,
        sourceKey: mailArchiveEntries.sourceKey,
      })
      .from(mailArchiveEntries)
      .where(
        inJsonList(
          mailArchiveEntries.id,
          staged.map((item) => item.id)
        )
      );

    const byId = new Map(rows.map((row) => [row.id, row]));
    const missing = staged.filter((item) => !byId.has(item.id));

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await registerArchiveEntries(
      env,
      missing.map((item) => ({
        id: item.id,
        mailboxId: item.mailboxId,
        direction: item.direction,
        sourceKey: item.key,
        createdAt: new Date(item.createdAt),
      }))
    );

    // Archived some other way (e.g. the copy landed but D1 didn't hear of
    // it), or given up on: the staged copy has no more use, and left there
    // it would crowd newer ones out of these pages.
    const done = staged.filter((item) => {
      const status = byId.get(item.id)?.status;

      return status === "archived" || status === "abandoned";
    });

    if (done.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await env.MAIL_STORAGE.delete(done.map((item) => item.key));
    }

    for (const item of staged) {
      const row = byId.get(item.id);

      if (
        row &&
        OPEN.some((status) => status === row.status) &&
        row.sourceKey !== item.key
      ) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- rare: a row recorded before its copy was staged
        await db
          .update(mailArchiveEntries)
          .set({ sourceKey: item.key })
          .where(eq(mailArchiveEntries.id, item.id));
      }
    }

    if (!listing.truncated) return;
    cursor = listing.cursor;
  }
}

/** The hourly cron and "Archive now": retries open entries; `force` skips the backoff. */
export async function runArchiveTick(
  env: Env,
  now = new Date(),
  force = false
) {
  if (!env.MAIL_ARCHIVE) return;

  try {
    await adoptStaged(env);
  } catch (error) {
    // The retries below don't depend on it.
    console.error("Mail archive could not adopt staged copies", error);
  }

  const open = await createDb(env.DB)
    .select()
    .from(mailArchiveEntries)
    .where(inArray(mailArchiveEntries.status, OPEN))
    // Least recently tried first, so failing copies take turns with the rest.
    .orderBy(asc(mailArchiveEntries.updatedAt))
    .limit(RETRY_BATCH * 3);

  const due = open
    .filter((entry) => force || archiveRetryDue(entry, now.getTime()))
    .slice(0, RETRY_BATCH);

  for (const entry of due) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one message in memory at a time
    await archiveEntry(env, entry.id);
  }
}

/** Administration → Mail archive. */
export async function archiveStatus(env: Env) {
  const db = createDb(env.DB);

  const [counts, open] = await Promise.all([
    db
      .select({
        status: mailArchiveEntries.status,
        count: sql<number>`count(*)`,
      })
      .from(mailArchiveEntries)
      .groupBy(mailArchiveEntries.status),
    db
      .select({
        id: mailArchiveEntries.id,
        mailbox: mailboxAddressSql,
        direction: mailArchiveEntries.direction,
        status: mailArchiveEntries.status,
        attempts: mailArchiveEntries.attempts,
        lastError: mailArchiveEntries.lastError,
        createdAt: mailArchiveEntries.createdAt,
      })
      .from(mailArchiveEntries)
      .leftJoin(mailboxes, eq(mailboxes.id, mailArchiveEntries.mailboxId))
      .where(inArray(mailArchiveEntries.status, [...OPEN, "abandoned"]))
      .orderBy(desc(mailArchiveEntries.createdAt))
      .limit(20),
  ]);

  const count = (status: Entry["status"]) =>
    Number(counts.find((row) => row.status === status)?.count ?? 0);

  return {
    enabled: Boolean(env.MAIL_ARCHIVE),
    years: env.MAIL_ARCHIVE_YEARS ? Number(env.MAIL_ARCHIVE_YEARS) : null,
    archived: count("archived"),
    pending: count("pending"),
    failed: count("failed"),
    abandoned: count("abandoned"),
    open: open.map((entry) => ({
      ...entry,
      createdAt: entry.createdAt.getTime(),
    })),
  };
}
