/** Email/import: uploaded messages stored as history. */
import { z } from "zod";

import { MAX_IMPORT_MESSAGE_BYTES } from "../../shared/mail-import";
import { importRawMessage } from "../mail/import";
import { loadComposerUpload, UploadValidationError } from "../mail/uploads";
import { mailboxStub } from "../mailbox";
import { placementForImport } from "../mailbox/jmap-placement";
import { trueSet } from "./email-methods";
import type { JmapAccount, JsonObject, RequestState } from "./method-core";
import {
  MAX_OBJECTS,
  MethodError,
  UPLOAD_BLOB,
  account,
  accountId,
  invalidProperties,
  methodIssue,
  setResult,
  utcDate,
} from "./method-core";

// ------------------------------------------------------------------ import

/** An Email/import object (RFC 8621 §4.8): an uploaded message, its one mailbox and $seen. */
const emailImportObject = z.object({
  blobId: z.string(),
  mailboxIds: trueSet
    .transform((ids) => Object.keys(ids))
    .refine((ids) => ids.length > 0, "An email is in at least one mailbox"),
  keywords: trueSet
    .nullish()
    .refine(
      (keywords) =>
        Object.keys(keywords ?? {}).every((name) => name === "$seen"),
      "Only the $seen keyword is stored"
    ),
  receivedAt: utcDate.nullish(),
});

export const emailImportArguments = z.object({
  accountId,
  ifInState: z.string().nullish(),
  emails: z.record(z.string(), z.json()).superRefine((emails, context) => {
    if (Object.keys(emails).length > MAX_OBJECTS) {
      methodIssue(context, "requestTooLarge", `At most ${MAX_OBJECTS} emails`);
    }
  }),
});

type EmailImportArguments = z.output<typeof emailImportArguments>;

/** The bytes of a blob uploaded to this account, or null when there is none. */
async function uploadedBlob(
  state: RequestState,
  owner: JmapAccount,
  blobId: string
) {
  const upload = UPLOAD_BLOB.exec(blobId);

  if (!upload) return null;

  try {
    return await loadComposerUpload({
      env: state.context.env,
      mailboxId: owner.id,
      userId: state.context.user.id,
      uploadId: upload[1],
    });
  } catch (error) {
    if (error instanceof UploadValidationError) return null;
    throw error;
  }
}

/**
 * Stores uploaded messages as the import CLI does: their date, mailbox and
 * read state kept, threaded, no AI, webhooks or push. A message imported
 * before (the same bytes or Message-ID) is alreadyExists.
 */
export async function emailImport(
  state: RequestState,
  args: EmailImportArguments
) {
  const owner = account(state, args.accountId);
  const { env, user } = state.context;

  // Imported mail shows as received, so only its owner may add to a mailbox (as with the CLI).
  if (!owner.isPersonal) {
    throw new MethodError(
      "forbidden",
      "Mail can be imported only into your own mailboxes"
    );
  }

  const stub = mailboxStub(env, owner.id);
  const oldState = await stub.jmapState();

  if (args.ifInState != null && args.ifInState !== oldState) {
    throw new MethodError("stateMismatch");
  }

  const { mailboxes } = await stub.jmapMailboxes(user.id, false);

  const folders = new Map(
    mailboxes
      .filter((row) => row.role === null)
      .map((row) => [row.id, row.name])
  );

  const created = new Map<string, JsonObject>();
  const notCreated = new Map<string, JsonObject>();

  for (const [creationId, input] of Object.entries(args.emails)) {
    const parsed = emailImportObject.safeParse(input);

    if (!parsed.success) {
      notCreated.set(creationId, invalidProperties(parsed.error.issues));
      continue;
    }

    const { blobId, mailboxIds, keywords, receivedAt } = parsed.data;
    const target = placementForImport((id) => folders.has(id), mailboxIds);

    if (!target) {
      notCreated.set(creationId, {
        type: "invalidProperties",
        properties: ["mailboxIds"],
        description: mailboxIds.includes("drafts")
          ? "Save drafts with Email/set, not Email/import"
          : "The email can't be in those Mailboxes",
      });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- one at a time, so a message given twice is stored once
    const upload = await uploadedBlob(state, owner, blobId);

    if (upload && upload.size > MAX_IMPORT_MESSAGE_BYTES) {
      notCreated.set(creationId, {
        type: "tooLarge",
        description: `Messages are limited to ${MAX_IMPORT_MESSAGE_BYTES / 1024 / 1024} MiB`,
      });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const object = upload ? await env.MAIL_STORAGE.get(upload.r2Key) : null;

    if (!object) {
      notCreated.set(creationId, { type: "blobNotFound", notFound: [blobId] });
      continue;
    }

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const raw = new Uint8Array(await object.arrayBuffer());

    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    const result = await importRawMessage({
      env,
      mailbox: owner,
      raw,
      importKey: raw,
      receivedAt: receivedAt ? Date.parse(receivedAt) : null,
      placement: target.placement,
      folderName: target.folderId
        ? (folders.get(target.folderId) ?? null)
        : null,
      seen: Object.hasOwn(keywords ?? {}, "$seen"),
      thread: null,
      direction: target.direction,
    });

    if (result.status === "unprocessable") {
      notCreated.set(creationId, {
        type: "invalidEmail",
        description: result.reason,
      });
    } else if (result.status === "duplicate") {
      notCreated.set(creationId, {
        type: "alreadyExists",
        existingId: result.id,
      });
    } else {
      state.createdIds.set(creationId, result.id);
      created.set(creationId, {
        id: result.id,
        blobId: `raw~${result.id}`,
        threadId: result.conversationId,
        size: raw.byteLength,
      });
    }
  }

  // Announces the imports now (counts, open apps, JMAP state), not with the alarm.
  if (created.size) await stub.finishImport();

  return {
    accountId: owner.id,
    oldState,
    newState: await stub.jmapState(),
    created: setResult(created),
    notCreated: setResult(notCreated),
  };
}
