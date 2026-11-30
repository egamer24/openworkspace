import { createDb } from "@open-workspace/core/module";
import { mailboxes } from "@open-workspace/core/schema";
import { eq } from "drizzle-orm";

import { mailboxReadCounts, signatures } from "../db/schema";
import { mailboxStub } from "../mailbox";
import { deleteRichImages } from "./rich-content";
import { signatureImagePrefix } from "./signatures";
import { composerUploadsOf, draftFileKey } from "./uploads";

/** Deletes every object under `prefix`, a page at a time. */
async function deletePrefix(bucket: R2Bucket, prefix: string) {
  let cursor: string | undefined;

  do {
    // oxlint-disable-next-line eslint/no-await-in-loop -- R2 lists one page at a time
    const page = await bucket.list({ prefix, limit: 1000, cursor });
    const keys = page.objects.map((object) => object.key);

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    if (keys.length) await bucket.delete(keys);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

/**
 * Core's `personErased` hook: what mail keeps for a person outside their own
 * addresses (core deletes those next, through `mailboxDeleted`). In every
 * mailbox that keeps mail: their drafts and files, uploads, read state and
 * spam undo receipts; and their signature, read counts and its images.
 * Push subscriptions and notification preferences go with their row. The
 * mail archive is write-once and keeps what it has. Each step finds
 * nothing the second time, so a retry after a failure is safe.
 */
export async function erasePersonMail(env: Env, userId: string) {
  const db = createDb(env.DB);

  const inboxes = await db
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(eq(mailboxes.delivery, "inbox"));

  await Promise.all(
    inboxes.map(({ id }) =>
      Promise.all([
        mailboxStub(env, id).forgetPerson(userId),
        deletePrefix(env.MAIL_STORAGE, draftFileKey(id, userId, "")),
        deletePrefix(env.MAIL_STORAGE, composerUploadsOf(id, userId)),
      ])
    )
  );

  await db.batch([
    db.delete(mailboxReadCounts).where(eq(mailboxReadCounts.userId, userId)),
    db.delete(signatures).where(eq(signatures.userId, userId)),
  ]);
  await deleteRichImages(env.MAIL_STORAGE, signatureImagePrefix(userId));
}
