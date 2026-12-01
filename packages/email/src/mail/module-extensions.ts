import { moduleExtensions } from "@open-workspace/core/ui";
import { toast } from "sonner";

import type { MessageCard } from "../extensions";
import { mailApi } from "../lib/mail-api";
import type { MessageAttachment } from "./types";

/** An attachment's bytes, through the route its download link uses. */
export async function attachmentContent(
  mailboxId: string,
  messageId: string,
  attachmentId: string
) {
  const response = await mailApi.api.mail.messages[":messageId"].attachments[
    ":attachmentId"
  ].$get({ param: { messageId, attachmentId }, query: { mailboxId } });

  if (!response.ok) {
    throw new Error(`Could not download the attachment (${response.status})`);
  }

  return response.blob();
}

function baseContentType(contentType: string) {
  return (contentType.split(";")[0] ?? "").trim().toLowerCase();
}

/** Each module card with the message's first part it is for. */
export function messageCards(attachments: readonly MessageAttachment[]) {
  return moduleExtensions("email.messageCards").flatMap((card: MessageCard) => {
    const types = new Set(card.contentTypes.map(baseContentType));

    const part = attachments.find((attachment) =>
      types.has(baseContentType(attachment.contentType))
    );

    return part ? [{ card, part }] : [];
  });
}

/** Runs a module's action, showing its failure. */
export async function runModuleAction(run: () => void | Promise<void>) {
  try {
    await run();
  } catch (error) {
    toast.error(
      error instanceof Error ? error.message : "The action didn't work"
    );
  }
}
