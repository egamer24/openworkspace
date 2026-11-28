import {
  adminPanelClass,
  AdminPanelBody,
  AdminPanelHeader,
  DelayedFallback,
  responseJson,
} from "@open-workspace/core/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, PenLine } from "lucide-react";

import { mailApi } from "../lib/mail-api";
import { mailboxesQuery } from "../mail/mail-queries";
import { signatureQuery } from "./settings-queries";
import { SignatureEditor } from "./signature-editor";
import type { SignatureBody } from "./signature-editor";

export function SignatureSettings() {
  const client = useQueryClient();
  const mailboxes = useQuery(mailboxesQuery());

  // The editor keeps its own state once loaded; a save refreshes the cache.
  const saved = useQuery(signatureQuery);

  const uploadMailbox = mailboxes.data?.mailboxes.find(
    (mailbox) => mailbox.kind === "personal" && mailbox.canSend
  );

  async function save(body: SignatureBody) {
    await responseJson(await mailApi.api.mail.signature.$put({ json: body }));
    await Promise.all([
      client.invalidateQueries({ queryKey: signatureQuery.queryKey }),
      client.invalidateQueries({ queryKey: mailboxesQuery().queryKey }),
    ]);
  }

  return (
    <div className={adminPanelClass}>
      <AdminPanelHeader
        Icon={PenLine}
        title="Signature"
        description="Added to messages you send from your own mailboxes. Shared inboxes use the signature their team sets."
      />
      <AdminPanelBody>
        <DelayedFallback
          pending={saved.isPending || mailboxes.isPending}
          fallback={
            <div className="text-muted-foreground flex items-center gap-2 py-5 text-sm">
              <LoaderCircle className="size-4 animate-spin" /> Loading
              signature…
            </div>
          }
        >
          {saved.data ? (
            <SignatureEditor
              saved={saved.data.signature}
              uploadMailboxId={uploadMailbox?.id}
              label="Your signature"
              placeholder="Your name, role, phone…"
              onSave={save}
            />
          ) : (
            <p className="text-destructive py-4 text-sm">
              Your signature couldn't be loaded.
            </p>
          )}
        </DelayedFallback>
      </AdminPanelBody>
    </div>
  );
}
