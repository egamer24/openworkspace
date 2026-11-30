import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { inboundMessageId } from "@open-workspace/email/worker/mail/inbound.ts";
import { z } from "zod";

import { readJson } from "./json.ts";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { runAlarmUntil } from "./mailbox-helpers.ts";
import {
  env,
  mailbox as mailboxStub,
  useFreshWorkspace,
  worker,
} from "./workspace.ts";

useFreshWorkspace();

/** Delivers raw mail through the mailbox's inbound queue; the stored message. */
async function deliver(
  mailboxId: string,
  input: {
    id: string;
    from: string;
    to: string[];
    cc?: string[];
    inReplyTo?: string;
    listId?: string;
    listPost?: string;
  }
) {
  const mailbox = mailboxStub(mailboxId);
  const rawObjectKey = `test/${input.id}.eml`;

  await env.MAIL_STORAGE.put(
    rawObjectKey,
    [
      `From: <${input.from}>`,
      `To: ${input.to.join(", ")}`,
      ...(input.cc ? [`Cc: ${input.cc.join(", ")}`] : []),
      `Subject: ${input.inReplyTo ? "Re: Plans" : "Plans"}`,
      `Message-ID: <${input.id}@example.net>`,
      ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
      ...(input.listId ? [`List-Id: ${input.listId}`] : []),
      ...(input.listPost ? [`List-Post: <mailto:${input.listPost}>`] : []),
      "",
      "Hello",
    ].join("\r\n")
  );
  await mailbox.enqueueInbound({
    id: input.id,
    mailboxId,
    rawObjectKey,
    envelopeFrom: input.from,
    envelopeTo: required(input.to[0], "the message has a recipient"),
    receivedAt: Date.now(),
  });

  return required(
    await runAlarmUntil(mailboxId, () =>
      mailbox.getEmail(inboundMessageId(input.id))
    ),
    `${input.id} is stored`
  );
}

describe("an inbound reply", () => {
  let cookie = "";
  let mailboxId = "";
  let own = "";

  beforeAll(async () => {
    cookie = await bootstrapAdmin();
    mailboxId = await firstMailboxId(cookie);

    const list = await readJson(
      await worker.fetch(
        new Request("http://example.test/api/mail/mailboxes", {
          headers: { cookie },
        })
      ),
      z.object({
        mailboxes: z.array(
          z.looseObject({ id: z.string(), address: z.string() })
        ),
      })
    );

    own = required(
      list.mailboxes.find((item) => item.id === mailboxId),
      "the admin's mailbox is listed"
    ).address;
  });

  it("to a group stays in it; a private one starts its own conversation", async () => {
    const parent = await deliver(mailboxId, {
      id: "group-parent",
      from: "anna@example.net",
      to: [own],
      cc: ["boris@example.net"],
    });

    const replyAll = await deliver(mailboxId, {
      id: "group-reply-all",
      from: "boris@example.net",
      to: ["anna@example.net"],
      cc: [own],
      inReplyTo: "<group-parent@example.net>",
    });

    expect(replyAll.conversationId).toBe(parent.conversationId);

    const privateReply = await deliver(mailboxId, {
      id: "group-private",
      from: "anna@example.net",
      to: [own],
      inReplyTo: "<group-parent@example.net>",
    });

    expect(privateReply.conversationId).not.toBe(parent.conversationId);
    expect(privateReply.inReplyToJson).toEqual(["<group-parent@example.net>"]);
  });

  it("from a one-to-one correspondent stays in the conversation", async () => {
    const parent = await deliver(mailboxId, {
      id: "direct-parent",
      from: "dana@example.net",
      to: [own],
    });

    const reply = await deliver(mailboxId, {
      id: "direct-reply",
      from: "dana@example.net",
      to: [own],
      inReplyTo: "<direct-parent@example.net>",
    });

    expect(reply.conversationId).toBe(parent.conversationId);
  });

  it("from someone the mailbox sent a Bcc to starts its own conversation", async () => {
    await mailboxStub(mailboxId).insertEmail({
      id: "msg_bcc_parent",
      conversationId: "conv_bcc_parent",
      direction: "outgoing",
      messageIdHeader: "<bcc-parent@example.test>",
      fromJson: [{ address: own, name: null }],
      toJson: [{ address: "anna@example.net", name: null }],
      ccJson: [{ address: "boris@example.net", name: null }],
      bccJson: [{ address: "carol@example.net", name: null }],
      subject: "Plans",
      preview: "Hello",
      bodyText: "Hello",
      timelineAt: new Date(),
      transportState: "submitted",
    });

    const visible = await deliver(mailboxId, {
      id: "bcc-visible-reply",
      from: "anna@example.net",
      to: [own],
      cc: ["boris@example.net"],
      inReplyTo: "<bcc-parent@example.test>",
    });

    expect(visible.conversationId).toBe("conv_bcc_parent");

    // Carol answers everyone she can see; the others never knew she had it.
    const hidden = await deliver(mailboxId, {
      id: "bcc-hidden-reply",
      from: "carol@example.net",
      to: [own],
      cc: ["anna@example.net", "boris@example.net"],
      inReplyTo: "<bcc-parent@example.test>",
    });

    expect(hidden.conversationId).not.toBe("conv_bcc_parent");
  });

  it("to a mailing list post stays only on the same list", async () => {
    const parent = await deliver(mailboxId, {
      id: "list-parent",
      from: "anna@example.net",
      to: [own],
      listId: "Team <team.lists.example.net>",
    });

    const onList = await deliver(mailboxId, {
      id: "list-reply",
      from: "boris@example.net",
      to: [own],
      inReplyTo: "<list-parent@example.net>",
      listId: "The team <TEAM.lists.example.net>",
    });

    expect(onList.conversationId).toBe(parent.conversationId);

    const otherList = await deliver(mailboxId, {
      id: "list-other",
      from: "boris@example.net",
      to: [own],
      inReplyTo: "<list-parent@example.net>",
      listId: "Others <others.lists.example.net>",
    });

    expect(otherList.conversationId).not.toBe(parent.conversationId);

    const offList = await deliver(mailboxId, {
      id: "list-off",
      from: "boris@example.net",
      to: [own],
      cc: ["anna@example.net"],
      inReplyTo: "<list-parent@example.net>",
    });

    expect(offList.conversationId).not.toBe(parent.conversationId);
  });

  it("to a list post, addressed to the list but not through it, stays on the list", async () => {
    const parent = await deliver(mailboxId, {
      id: "list-all-parent",
      from: "anna@example.net",
      // The envelope's recipient is the first: this mailbox.
      to: [own],
      cc: ["team@lists.example.net"],
      listId: "Team <team.lists.example.net>",
      listPost: "team@lists.example.net",
    });

    const replyAll = await deliver(mailboxId, {
      id: "list-all-reply",
      from: "anna@example.net",
      to: [own, "boris@example.net"],
      cc: ["Team@lists.example.net"],
      inReplyTo: "<list-all-parent@example.net>",
    });

    expect(replyAll.conversationId).toBe(parent.conversationId);
  });

  it("names its sender in the list after your own reply to it", async () => {
    await mailboxStub(mailboxId).insertEmail({
      id: "msg_named_parent",
      conversationId: "conv_named_parent",
      direction: "incoming",
      fromJson: [{ address: "Kai@Lumen.example", name: "Kai Lindqvist" }],
      toJson: [{ address: own, name: null }],
      subject: "Lumen",
      timelineAt: new Date(Date.now() - 60_000),
      transportState: "received",
    });

    const reply = await worker.fetch(
      new Request(
        "http://example.test/api/mail/messages/msg_named_parent/replies",
        {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({
            requestId: crypto.randomUUID(),
            mailboxId,
            mode: "reply",
            bodyText: "Thanks",
            attachments: [],
          }),
        }
      )
    );

    expect(reply.status).toBe(201);
    await reply.json();

    const { conversations } = await readJson(
      await worker.fetch(
        new Request(
          `http://example.test/api/mail/conversations?mailboxId=${mailboxId}&folder=inbox`,
          { headers: { cookie } }
        )
      ),
      z.object({
        conversations: z.array(
          z.looseObject({
            conversationId: z.string(),
            direction: z.string(),
            conversationLabel: z.string(),
          })
        ),
      })
    );

    // The row's latest message is the reply, which names Kai by address.
    expect(
      conversations.find((row) => row.conversationId === "conv_named_parent")
    ).toMatchObject({
      direction: "outgoing",
      conversationLabel: "Kai Lindqvist",
    });
  });
});
