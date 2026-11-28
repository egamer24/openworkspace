import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { issueDownloadLink } from "@open-workspace/email/worker/mail/download-links.ts";
import { inboundMessageId } from "@open-workspace/email/worker/mail/inbound.ts";
import { messageIdForRequest } from "@open-workspace/email/worker/mail/outbound.ts";
import { z } from "zod";

import { readJson } from "./json.ts";
import {
  bootstrapAdmin,
  drainInbound,
  firstMailboxId,
} from "./mail-flow-helpers.ts";
import { env, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const composedBody = z.looseObject({ messageId: z.string() });

let cookie = "";
let mailboxId = "";

beforeAll(async () => {
  cookie = await bootstrapAdmin();
  mailboxId = await firstMailboxId(cookie);
});

/** Delivers a message to the admin's mailbox; the stored message. */
async function deliver(
  subject: string,
  body: string[],
  contentType = "text/plain; charset=utf-8"
) {
  const id = `delivery_${crypto.randomUUID()}`;
  const rawObjectKey = `test/${id}/raw.eml`;
  await env.MAIL_STORAGE.put(
    rawObjectKey,
    [
      "From: Alice <alice@sender.example>",
      "To: admin@example.test",
      `Subject: ${subject}`,
      `Message-ID: <${crypto.randomUUID()}@sender.example>`,
      "MIME-Version: 1.0",
      `Content-Type: ${contentType}`,
      "",
      ...body,
      "",
    ].join("\r\n")
  );
  await mailbox(mailboxId).enqueueInbound({
    id,
    mailboxId,
    rawObjectKey,
    envelopeFrom: "alice@sender.example",
    envelopeTo: "admin@example.test",
    receivedAt: Date.now(),
  });
  await drainInbound(mailboxId);

  return required(
    await mailbox(mailboxId).getEmail(inboundMessageId(id)),
    "the delivered message is stored"
  );
}

/** Forwards a message and reads the stored outgoing copy. */
async function forward(
  messageId: string,
  bodyHtml?: string,
  forwardedAttachmentIds?: string[]
) {
  const response = await worker.fetch(
    new Request(`http://example.test/api/mail/messages/${messageId}/forward`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        mailboxId,
        to: ["forward-recipient@example.net"],
        cc: [],
        bcc: [],
        bodyText: "FYI.",
        forwardedAttachmentIds,
        bodyHtml,
      }),
    })
  );

  expect(response.status).toBe(201);
  const { messageId: forwardId } = await readJson(response, composedBody);

  return required(
    await mailbox(mailboxId).getEmail(forwardId),
    "the forward is stored"
  );
}

describe("forwarding received mail", () => {
  it("keeps the end of a long report in the plain and HTML forward", async () => {
    const lines = [
      ...Array.from(
        { length: 800 },
        () => "Quarterly figures and budget items."
      ),
      "Approved <final>",
    ];

    const report = await deliver("Quarterly report", lines);
    const sent = await forward(report.id, "<p>FYI.</p>");
    expect(sent.bodyText).toContain(lines.join("\n"));
    const key = required(sent.bodyHtmlR2Key, "the forward has an HTML part");
    const html = required(await env.MAIL_STORAGE.get(key), "the stored HTML");
    expect(await html.text()).toContain("Approved &lt;final&gt;</pre>");
  });

  it("keeps the rows of an HTML estimate without links", async () => {
    const table =
      "<table><tr><th>Item</th><th>Cost</th></tr><tr><td>Design</td><td>300</td></tr></table>";

    const source = await deliver(
      "Estimate",
      [table],
      "text/html; charset=utf-8"
    );

    const sent = await forward(source.id);
    const key = required(sent.bodyHtmlR2Key, "forwarded HTML");
    expect(await (await env.MAIL_STORAGE.get(key))?.text()).toContain(table);
  });

  it("replaces the source file link in place and omits it when the file is removed", async () => {
    const id = "msg_review_linked_report";
    const fileId = "att_report";

    const { downloadUrl, downloadExpiresAt, downloadTokenHash } =
      await issueDownloadLink(
        "http://example.test",
        mailboxId,
        id,
        fileId,
        new Date(0)
      );

    const key = "test/forward-linked/report";
    const htmlKey = "test/forward-linked/body.html";
    const bytes = 4 * 1024 * 1024;
    await env.MAIL_STORAGE.put(key, "x".repeat(bytes));
    const external = "https://example.org/terms";
    await env.MAIL_STORAGE.put(
      htmlKey,
      `<p>Start</p><a href="${downloadUrl}">report.txt</a><p>End</p><a href="${external}">Terms</a>`
    );
    await mailbox(mailboxId).insertEmail({
      id,
      conversationId: "conv_review_linked_report",
      direction: "outgoing",
      fromJson: [{ address: "admin@example.test", name: null }],
      subject: "Report",
      bodyText: `Start\nreport.txt: ${downloadUrl}\nEnd\n${external}`,
      bodyHtmlR2Key: htmlKey,
      timelineAt: new Date(),
      transportState: "submitted",
      attachmentsJson: [
        {
          id: fileId,
          r2Key: key,
          filename: "report.txt",
          contentType: "text/plain",
          size: bytes,
          contentId: null,
          disposition: "attachment",
          delivery: "download_link",
          downloadExpiresAt,
          downloadTokenHash,
        },
      ],
    });

    const kept = await forward(id, "<p>FYI.</p>", [fileId]);

    const html = await (
      await env.MAIL_STORAGE.get(required(kept.bodyHtmlR2Key, "forward HTML"))
    )?.text();

    const links = [
      ...(html ?? "").matchAll(/href="([^"]+\/api\/downloads\/mail\/[^"]+)"/gu),
    ].map((match) => match[1]);

    expect(links).toHaveLength(1);
    const fresh = required(links[0], "fresh link");
    expect(fresh).not.toBe(downloadUrl);
    expect(kept.bodyText).toContain(`Start\nreport.txt: ${fresh}\nEnd`);
    expect(html).toContain(external);
    const download = await worker.fetch(fresh);
    expect(download.status).toBe(200);
    expect((await download.arrayBuffer()).byteLength).toBe(bytes);

    const removed = await forward(id, "<p>FYI.</p>", []);
    expect(removed.attachmentsJson).toHaveLength(0);
    expect(removed.bodyText).not.toContain(downloadUrl);

    const edited = await (
      await env.MAIL_STORAGE.get(required(removed.bodyHtmlR2Key, "edited HTML"))
    )?.text();

    expect(edited).not.toContain("/api/downloads/mail/");
    expect(edited).toContain(external);
  });

  it("keeps HTML link destinations in both parts, even with a plain-text covering note", async () => {
    const source = await deliver(
      "Document",
      [
        "--parts",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "Read the plan",
        "--parts",
        "Content-Type: text/html; charset=utf-8",
        "",
        '<a href="https://docs.example/plan?a=1&amp;b=2"><strong>Read the plan</strong></a>',
        '<a href="https://docs.example/details"><img src="https://assets.example/button.png"></a>',
        "--parts--",
      ],
      'multipart/alternative; boundary="parts"'
    );

    const sent = await forward(source.id);
    expect(sent.bodyText).toContain(
      "Read the plan: https://docs.example/plan?a=1&b=2"
    );
    expect(sent.bodyText).toContain("https://docs.example/details");

    const key = required(sent.bodyHtmlR2Key, "the forward keeps an HTML part");

    const html = await required(
      await env.MAIL_STORAGE.get(key),
      "stored HTML"
    ).text();

    expect(html).toContain(
      '<a href="https://docs.example/plan?a=1&amp;b=2"><strong>Read the plan</strong></a>'
    );
    expect(html).toContain(
      '<a href="https://docs.example/details">https://docs.example/details</a>'
    );
    expect(html).not.toContain("assets.example");
  });

  it("rejects a forward whose body exceeds the sending budget before storing it", async () => {
    const original = await deliver("Large report", ["See appendix."]);
    const requestId = crypto.randomUUID();

    const response = await worker.fetch(
      new Request(
        `http://example.test/api/mail/messages/${original.id}/forward`,
        {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            requestId,
            mailboxId,
            to: ["reader@example.test"],
            bodyText: "式".repeat(400_000),
            bodyHtml: "式".repeat(950_000),
          }),
        }
      )
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { code: "TOO_LARGE" },
    });
    const outgoingId = await messageIdForRequest(mailboxId, requestId);
    expect(await mailbox(mailboxId).getEmail(outgoingId)).toBeNull();
  });

  it("carries the quoted chain below a reply's own text", async () => {
    const reply = await deliver("Re: Budget", [
      "See below.",
      "",
      "On Mon, Bob wrote:",
      "> The budget is 40k for Q3.",
    ]);

    expect(reply.quotedText).toContain("The budget is 40k");

    const { bodyText: text } = await forward(reply.id);
    expect(text).toContain("See below.");
    expect(text).toContain("On Mon, Bob wrote:\n> The budget is 40k for Q3.");
  });

  it("carries a message that starts with an Outlook header block, and previews it", async () => {
    const forwarded = await deliver("FW: Contract", [
      "From: Carol <carol@vendor.example>",
      "Sent: Monday, July 6, 2026 9:00 AM",
      "Subject: Contract",
      "",
      "The signed contract is ready.",
    ]);

    expect(forwarded.bodyText).toBe("");
    expect(forwarded.preview).toContain("The signed contract is ready.");

    const { bodyText: text } = await forward(forwarded.id);
    expect(text).toContain("The signed contract is ready.");
  });
});
