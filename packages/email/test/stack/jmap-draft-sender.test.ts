import { expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import {
  MCP_TEST_ORIGIN as origin,
  mcpAccessToken,
} from "@open-workspace/core/testing";
import { z } from "zod";

import { args, jmap } from "./jmap-helpers.ts";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { env, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

it("shows the sending alias on a reply draft and rejects a conflicting From", async () => {
  const cookie = await bootstrapAdmin();
  const accountId = await firstMailboxId(cookie);

  const user = required(
    await env.DB.prepare("SELECT id FROM users WHERE role = 'admin'").first<{
      id: string;
    }>(),
    "the admin exists"
  );

  const billing = "billing@example.test";

  const alias = await worker.fetch("http://example.test/api/admin/mailboxes", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({
      address: billing,
      displayName: "Billing",
      ownerUserId: user.id,
      teamId: null,
      delivery: "alias",
      aliasOf: accountId,
    }),
  });

  expect(alias.status).toBe(201);
  await mailbox(accountId).insertEmail({
    id: "msg_alias_invoice",
    conversationId: "conv_alias_invoice",
    direction: "incoming",
    subject: "Invoice",
    messageIdHeader: "<invoice@example.net>",
    envelopeTo: billing,
    fromJson: [{ address: "client@example.net", name: null }],
    toJson: [{ address: billing, name: null }],
    bodyText: "Please confirm",
    timelineAt: new Date(),
    transportState: "received",
  });

  const { accessToken } = await mcpAccessToken(cookie, {
    resource: `${origin}/jmap`,
    scope: "mail.read mail.send",
  });

  const message = {
    to: [{ email: "client@example.net" }],
    textBody: [{ partId: "t" }],
    bodyValues: { t: { value: "Confirmed" } },
  };

  const reply = {
    ...message,
    inReplyTo: ["invoice@example.net"],
    mailboxIds: { drafts: true },
  };

  const [created] = await jmap(accessToken, [
    [
      "Email/set",
      {
        accountId,
        create: {
          reply: { ...reply, from: [{ email: billing }] },
          wrongReply: { ...reply, from: [{ email: "admin@example.test" }] },
          wrongNew: { ...message, from: [{ email: billing }] },
        },
      },
      "create",
    ],
  ]);

  expect(args(created).notCreated).toMatchObject({
    wrongReply: { type: "invalidProperties", properties: ["from"] },
    wrongNew: { type: "invalidProperties", properties: ["from"] },
  });

  const {
    reply: { id },
  } = z
    .object({ reply: z.object({ id: z.string() }) })
    .parse(args(created).created);

  const readFrom = async (emailId: string) => {
    const [response] = await jmap(accessToken, [
      ["Email/get", { accountId, ids: [emailId], properties: ["from"] }, "get"],
    ]);

    expect(args(response).list).toMatchObject([
      { from: [{ email: billing, name: "Billing" }] },
    ]);
  };

  await readFrom(id);

  const bySender = (from: string) => ({
    accountId,
    filter: { inMailbox: "drafts", from },
  });

  const [byAlias, byPrimary] = await jmap(accessToken, [
    ["Email/query", bySender(billing), "alias"],
    ["Email/query", bySender("admin@example.test"), "primary"],
  ]);

  expect(args(byAlias).ids).toContain(id);
  expect(args(byPrimary).ids).not.toContain(id);

  const draftApi = (path: string) =>
    worker.fetch(`http://example.test/api/mail/${path}`, {
      headers: { cookie },
    });

  const list = await draftApi(
    `conversations?mailboxId=${accountId}&folder=drafts&search=billing`
  );

  expect(await list.json()).toMatchObject({
    conversations: [{ id, fromAddress: billing }],
  });
  const editor = await draftApi(`drafts/${id}?mailboxId=${accountId}`);
  expect(await editor.json()).toMatchObject({
    draft: { id, fromAddress: billing },
  });

  const mime = await worker.fetch(
    new Request(
      `${origin}/jmap/download/${accountId}/draft~${id}/invoice.eml`,
      { headers: { authorization: `Bearer ${accessToken}` } }
    )
  );

  expect(mime.status).toBe(200);
  expect(await mime.text()).toMatch(/^From: .*<billing@example\.test>/imu);

  const [submitted] = await jmap(accessToken, [
    [
      "EmailSubmission/set",
      { accountId, create: { reply: { emailId: id } } },
      "send",
    ],
  ]);

  const sent = z
    .object({ reply: z.object({ emailId: z.string() }) })
    .parse(args(submitted).created);

  await readFrom(sent.reply.emailId);
});
