import { expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import {
  MCP_TEST_ORIGIN as origin,
  mcpAccessToken,
} from "@open-workspace/core/testing";
import PostalMime from "postal-mime";

import {
  args,
  downloadPart,
  firstPart,
  getResult,
  jmap,
  result,
} from "./jmap-helpers.ts";
import type { MethodCall } from "./jmap-helpers.ts";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { env, mailbox, worker, useFreshWorkspace } from "./workspace.ts";

useFreshWorkspace();

it("opens a web forward draft with the same quote and selected files in JMAP and MIME", async () => {
  const cookie = await bootstrapAdmin();
  const accountId = await firstMailboxId(cookie);

  const { accessToken } = await mcpAccessToken(cookie, {
    scope: "mail.read",
    resource: `${origin}/jmap`,
  });

  const sourceEmailId = "msg_jmap_forward_proposal";
  const conversationId = "conv_jmap_forward_proposal";
  const draftId = `drf_${crypto.randomUUID()}`;

  const file = {
    id: "proposal",
    filename: "proposal.pdf",
    contentType: "application/pdf",
    size: 3,
    disposition: "inline" as const,
    contentId: "original",
    delivery: "attached" as const,
    r2Key: "test/forward/proposal.pdf",
    downloadTokenHash: null,
    downloadExpiresAt: null,
  };

  await env.MAIL_STORAGE.put(file.r2Key, "PDF", {
    httpMetadata: { contentType: file.contentType },
  });
  await env.MAIL_STORAGE.put(
    "test/forward/source.html",
    "<p>Original <strong>proposal</strong></p>"
  );
  await mailbox(accountId).insertEmail({
    id: sourceEmailId,
    conversationId,
    direction: "incoming",
    subject: "Proposal",
    fromJson: [{ address: "ops@example.net", name: null }],
    bodyText: "Original proposal",
    bodyHtmlR2Key: "test/forward/source.html",
    timelineAt: new Date(),
    transportState: "received",
    attachmentsJson: [
      file,
      { ...file, id: "internal", filename: "internal.pdf" },
    ],
  });

  const url = `${origin}/api/mail/drafts/${draftId}?mailboxId=${accountId}`;

  const save = (expectedVersion: number, forwardedAttachmentIds: string[]) =>
    worker.fetch(
      new Request(url, {
        method: "PUT",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion,
          kind: "forward",
          sourceEmailId,
          conversationId,
          forwardedAttachmentIds,
          subject: "Fwd: Proposal",
          bodyText: "For approval",
        }),
      })
    );

  const saved = await save(0, ["proposal"]);
  expect(saved.status).toBe(200);

  const query: MethodCall = [
    "Email/query",
    { accountId, filter: { inMailbox: "drafts", hasAttachment: true } },
    "q",
  ];

  const [get, matches, textMatches] = await jmap(accessToken, [
    ["Email/get", { accountId, ids: [draftId], fetchAllBodyValues: true }, "g"],
    query,
    [
      "Email/query",
      { accountId, filter: { inMailbox: "drafts", text: "approval original" } },
      "search",
    ],
  ]);

  expect(args(textMatches).ids).toEqual([draftId]);

  const webSearch = await worker.fetch(
    new Request(
      `${origin}/api/mail/conversations?mailboxId=${accountId}&folder=drafts&search=approval%20original`,
      { headers: { cookie } }
    )
  );

  expect(await webSearch.json()).toMatchObject({
    conversations: [{ draftId }],
  });

  const draft = required(result(get, getResult).list[0], "the forward draft");
  expect(draft).toMatchObject({
    hasAttachment: true,
    inReplyTo: null,
    attachments: [
      { name: "proposal.pdf", disposition: "attachment", cid: null },
    ],
  });
  expect(args(matches).ids).toContain(draftId);

  const text = await downloadPart(
    accessToken,
    accountId,
    firstPart.parse(draft.textBody)
  );

  const html = await downloadPart(
    accessToken,
    accountId,
    firstPart.parse(draft.htmlBody)
  );

  expect(text).toContain("For approval");
  expect(text).toContain("Original proposal");
  expect(html).toContain("<strong>proposal</strong>");
  expect(draft.bodyValues).toMatchObject({
    text: { value: text },
    html: { value: html },
  });
  expect(
    await downloadPart(
      accessToken,
      accountId,
      firstPart.parse(draft.attachments)
    )
  ).toBe("PDF");

  const download = await worker.fetch(
    new Request(
      `${origin}/jmap/download/${accountId}/${draft.blobId}/proposal.eml`,
      { headers: { authorization: `Bearer ${accessToken}` } }
    )
  );

  expect(download.status).toBe(200);

  const mime = await PostalMime.parse(await download.arrayBuffer(), {
    attachmentEncoding: "base64",
  });

  expect(mime.text?.trim().replaceAll("\r\n", "\n")).toBe(text);
  expect(mime.html?.trim()).toBe(html);
  expect(mime.attachments.map((part) => part.filename)).toEqual([
    "proposal.pdf",
  ]);
  expect(mime.attachments[0]?.content).toBe(btoa("PDF"));

  expect((await save(1, [])).status).toBe(200);

  const [withoutFile, removed] = await jmap(accessToken, [
    [
      "Email/get",
      {
        accountId,
        ids: [draftId],
        properties: ["hasAttachment", "attachments"],
      },
      "g",
    ],
    query,
  ]);

  expect(result(withoutFile, getResult).list).toEqual([
    { hasAttachment: false, attachments: [], id: draftId },
  ]);
  expect(args(removed).ids).not.toContain(draftId);
});
