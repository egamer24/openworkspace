import { expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import {
  MCP_TEST_ORIGIN as origin,
  mcpAccessToken,
} from "@open-workspace/core/testing";
import { z } from "zod";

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
import { env, mailbox, useFreshWorkspace } from "./workspace.ts";

useFreshWorkspace();

it("reuses a received attachment when saving a draft or submitting immediately", async () => {
  const cookie = await bootstrapAdmin();
  const accountId = await firstMailboxId(cookie);
  const resource = `${origin}/jmap`;

  const { accessToken, clientId } = await mcpAccessToken(cookie, {
    resource,
    scope: "mail.read mail.send",
  });

  const emailId = "msg_jmap_received_file";
  const key = "test/jmap/reusable-agenda";
  await env.MAIL_STORAGE.put(key, "Agenda", {
    httpMetadata: { contentType: "text/plain" },
  });
  await mailbox(accountId).insertEmail({
    id: emailId,
    conversationId: "conv_received_file",
    direction: "incoming",
    subject: "Attached agenda",
    fromJson: [{ address: "ada@example.net", name: null }],
    bodyText: "Attached.",
    timelineAt: new Date(),
    transportState: "received",
    attachmentsJson: [
      {
        id: "agenda",
        filename: "agenda.txt",
        size: 6,
        contentType: "text/plain",
        disposition: "attachment",
        contentId: null,
        delivery: "attached",
        r2Key: key,
        downloadTokenHash: null,
        downloadExpiresAt: null,
      },
    ],
  });

  const attachmentsOf = async (id: string) => {
    const [response] = await jmap(accessToken, [
      ["Email/get", { accountId, ids: [id], properties: ["attachments"] }, "g"],
    ]);

    return required(result(response, getResult).list[0], "the email exists")
      .attachments;
  };

  const [{ blobId }] = firstPart.parse(await attachmentsOf(emailId));

  const message = {
    to: [{ email: "team@example.net" }],
    subject: "Meeting",
    textBody: [{ partId: "body", type: "text/plain" }],
    bodyValues: { body: { value: "See attached." } },
    attachments: [{ blobId }],
  };

  const create: MethodCall = [
    "Email/set",
    {
      accountId,
      create: {
        kept: { ...message, mailboxIds: { drafts: true } },
        now: message,
      },
    },
    "create",
  ];

  const sender = await mcpAccessToken(cookie, {
    resource,
    clientId,
    scope: "mail.send",
  });

  const [denied] = await jmap(sender.accessToken, [create]);
  expect(args(denied).notCreated).toMatchObject({
    kept: { type: "forbidden" },
    now: { type: "forbidden" },
  });

  const [saved, sent] = await jmap(accessToken, [
    create,
    [
      "EmailSubmission/set",
      { accountId, create: { send: { emailId: "#now" } } },
      "send",
    ],
  ]);

  const keptId = z
    .object({ kept: z.object({ id: z.string() }) })
    .parse(args(saved).created).kept.id;

  const sentId = z
    .object({ send: z.object({ emailId: z.string() }) })
    .parse(args(sent).created).send.emailId;

  await env.MAIL_STORAGE.delete(key);

  await Promise.all(
    [keptId, sentId].map(async (id) => {
      const parts = await attachmentsOf(id);
      expect(parts).toMatchObject([
        { name: "agenda.txt", type: "text/plain", size: 6 },
      ]);
      expect(
        await downloadPart(accessToken, accountId, firstPart.parse(parts))
      ).toBe("Agenda");
    })
  );
});
