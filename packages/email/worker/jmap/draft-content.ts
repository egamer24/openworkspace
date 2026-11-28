import {
  appendForwardedMessage,
  selectedForwardFiles,
} from "../mail/outbound-content";
import { plainBody, readableDraftText } from "../mail/plain-body";
import type { JmapDraftRow } from "../mailbox/jmap-email-rows";

/** Web drafts keep the note and source file selection separately until send. */
export async function draftContent(bucket: R2Bucket, draft: JmapDraftRow) {
  const sourceFiles = draft.sourceFiles ?? [];

  const uploads = (draft.attachments ?? []).map((file) => ({
    ...file,
    partId: `att-${file.uploadId}`,
    blobId: `upl~${file.uploadId}`,
  }));

  const forwarded = selectedForwardFiles(sourceFiles, draft.selectedIds).map(
    (file) => ({
      ...file,
      partId: `fwd-${file.id}`,
      blobId: `att~${draft.forwardId}~${file.id}`,
      disposition: "attachment" as const,
      contentId: null,
    })
  );

  const bodyText = readableDraftText(draft.bodyText, draft.attachments);

  const body = draft.forwardBody
    ? await appendForwardedMessage(
        bucket,
        plainBody(bodyText, draft.bodyHtml),
        draft.bodyHtml ?? undefined,
        { ...draft.forwardBody, attachmentsJson: sourceFiles },
        // The draft contains MIME parts. No outgoing download links exist yet.
        new Map()
      )
    : { bodyText, bodyHtml: draft.bodyHtml ?? undefined };

  return { ...body, attachments: [...uploads, ...forwarded] };
}
