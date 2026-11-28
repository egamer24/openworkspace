import { createId } from "@open-workspace/core/module";
import { z } from "zod";

import { MAIL_READ_SCOPE } from "../../shared/permissions";
import {
  copyAttachmentToUpload,
  describeComposerUpload,
  UploadValidationError,
} from "../mail/uploads";
import { mailboxStub } from "../mailbox";
import { ATTACHMENT_BLOB, UPLOAD_BLOB } from "./method-core";
import type { JmapAccount, RequestState } from "./method-core";

export const draftAttachment = z
  .object({
    blobId: z
      .string()
      .refine(
        (id) => UPLOAD_BLOB.test(id) || ATTACHMENT_BLOB.test(id),
        "Expected an upload or message attachment blob"
      ),
    name: z.string().nullish(),
    type: z.string().nullish(),
    disposition: z.string().nullish(),
    cid: z
      .string()
      .nullish()
      .transform((cid) => cid?.replaceAll(/^<|>$/gu, "") || undefined),
  })
  .superRefine((part, context) => {
    if (part.disposition === "inline" && !part.cid) {
      context.addIssue({
        code: "custom",
        path: ["cid"],
        message: "Inline attachments need a cid",
      });
    }
  })
  .transform((part) => ({
    blobId: part.blobId,
    uploadId: UPLOAD_BLOB.exec(part.blobId)?.[1] ?? createId("upl"),
    name: part.name,
    type: part.type,
    disposition:
      part.disposition === "inline"
        ? ("inline" as const)
        : ("attachment" as const),
    contentId: part.disposition === "inline" ? part.cid : undefined,
  }));

/** Both saved and one-request drafts use uploads owned by their sender. */
export async function prepareDraftAttachments(
  state: RequestState,
  account: JmapAccount,
  parts: z.output<typeof draftAttachment>[]
) {
  if (
    parts.some((part) => ATTACHMENT_BLOB.test(part.blobId)) &&
    (!account.canSend || !state.context.scopes.includes(MAIL_READ_SCOPE))
  ) {
    return {
      type: "forbidden",
      description: "Reusing a mailbox attachment requires read and send access",
    };
  }

  const { env, user } = state.context;

  try {
    await Promise.all(
      parts.map(async (part) => {
        const ref = {
          env,
          userId: user.id,
          mailboxId: account.id,
          uploadId: part.uploadId,
        };

        const source = ATTACHMENT_BLOB.exec(part.blobId);

        if (!source) {
          await describeComposerUpload({
            ...ref,
            filename: part.name ?? "attachment",
            contentType: part.type ?? "application/octet-stream",
          });

          return;
        }

        const file = await mailboxStub(env, account.id).getAttachment(
          source[1],
          source[2]
        );

        if (!file) throw new UploadValidationError("Attachment was not found");
        await copyAttachmentToUpload({
          ...ref,
          sourceKey: file.r2Key,
          size: file.size,
          filename: part.name ?? file.filename,
          contentType: part.type ?? file.contentType,
        });
      })
    );

    return null;
  } catch (error) {
    if (!(error instanceof UploadValidationError)) throw error;

    return { type: "blobNotFound", description: error.message };
  }
}
