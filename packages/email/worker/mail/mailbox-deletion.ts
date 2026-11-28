import { mailboxStub } from "../mailbox";
import { archiveMailboxNow } from "./archive";
import { deleteRichImages } from "./rich-content";
import { signatureImagePrefix } from "./signatures";
import { mailboxPrefix } from "./storage-keys";

/**
 * Deletes the mailbox's objects a page at a time, except raw copies the
 * mail archive doesn't have yet (`keep`): those stay in the bucket.
 */
async function deleteMailboxObjects(
  bucket: R2Bucket,
  mailboxId: string,
  keep: Set<string>
) {
  const prefix = mailboxPrefix(mailboxId);
  let cursor: string | undefined;

  do {
    // oxlint-disable-next-line eslint/no-await-in-loop -- R2 lists one page at a time
    const page = await bucket.list({ prefix, limit: 1000, cursor });

    const keys = page.objects
      .map((object) => object.key)
      .filter((key) => !keep.has(key));

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    if (keys.length) await bucket.delete(keys);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export async function deleteMailboxStorage(env: Env, mailboxId: string) {
  // Archive what's still open first, so its raw copies can go too. Those
  // that still fail stay until the archive's retry copies them, which then
  // deletes them.
  const keep = await archiveMailboxNow(env, mailboxId);

  await Promise.all([
    mailboxStub(env, mailboxId).deleteMailboxData(),
    deleteMailboxObjects(env.MAIL_STORAGE, mailboxId, keep),
    // The signature's row goes with the mailbox's (foreign key); its images here.
    deleteRichImages(env.MAIL_STORAGE, signatureImagePrefix(mailboxId)),
  ]);
}
