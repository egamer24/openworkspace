import { describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { inboundMessageId } from "@open-workspace/email/worker/mail/inbound.ts";
import type { MailboxState } from "@open-workspace/email/worker/mailbox/folder-model.ts";
import type { NewEmail } from "@open-workspace/email/worker/mailbox/schema.ts";
import { z } from "zod";

import { runAlarmUntil, movedCount } from "./mailbox-helpers.ts";
import { pollUntil } from "./poll.ts";
import {
  env,
  hooks,
  mailbox as mailboxStub,
  useFreshWorkspace,
} from "./workspace.ts";

useFreshWorkspace();

/** A push job that sends a new-mail notification (the others carry JMAP state). */
const pushDispatch = z.looseObject({ type: z.literal("dispatch") });

function incoming(input: {
  id: string;
  conversationId: string;
  timelineAt: Date;
  bodyText: string;
}) {
  return {
    id: input.id,
    conversationId: input.conversationId,
    direction: "incoming",
    fromJson: [{ address: `${input.id}@example.net`, name: null }],
    toJson: [{ address: "me@example.test", name: null }],
    subject: `Subject ${input.id}`,
    preview: input.bodyText,
    bodyText: input.bodyText,
    timelineAt: input.timelineAt,
    transportState: "received",
  } satisfies NewEmail;
}

/** A classifier that puts mail mentioning "Spam offer" in Spam. */
function spamClassifier() {
  const decision = (spam: boolean) =>
    JSON.stringify({
      spam,
      spamConfidence: spam ? 0.99 : 0.01,
      folderId: null,
      folderConfidence: 0,
      reason: spam ? "Unsolicited promotion" : "A reply",
    });

  return {
    mode: "rules" as const,
    rules: [{ includes: "Spam offer", text: decision(true) }],
    fallback: decision(false),
  };
}

/**
 * Delivers a message (a reply to `inReplyTo`, if any) and waits until it is
 * stored. Its Message-ID is `<id@example.net>` unless `messageId` says.
 */
async function deliverInbound(
  mailbox: ReturnType<typeof mailboxStub>,
  mailboxId: string,
  delivery: {
    id: string;
    from: string;
    body: string;
    inReplyTo: string | null;
    messageId?: string;
    /** Trace headers above the message's own, as Cloudflare adds them. */
    trace?: string[];
  }
) {
  const rawObjectKey = `test/${delivery.id}.eml`;
  await env.MAIL_STORAGE.put(
    rawObjectKey,
    [
      ...(delivery.trace ?? []),
      `From: <${delivery.from}>`,
      "To: me@example.test",
      delivery.inReplyTo ? "Subject: Re: The original" : "Subject: New",
      `Message-ID: ${delivery.messageId ?? `<${delivery.id}@example.net>`}`,
      ...(delivery.inReplyTo
        ? [
            `In-Reply-To: ${delivery.inReplyTo}`,
            `References: ${delivery.inReplyTo}`,
          ]
        : []),
      "",
      delivery.body,
    ].join("\r\n")
  );
  await mailbox.enqueueInbound({
    id: delivery.id,
    mailboxId,
    rawObjectKey,
    envelopeFrom: delivery.from,
    envelopeTo: "me@example.test",
    receivedAt: Date.now(),
  });

  return required(
    await runAlarmUntil(mailboxId, () =>
      mailbox.getEmail(inboundMessageId(delivery.id))
    ),
    `${delivery.id} is stored`
  );
}

/** A message's split marker: the conversation it was kept out of as spam. */
async function splitMarker(mailboxId: string, emailId: string) {
  const [row] = await hooks.mailboxRows(
    mailboxId,
    z.object({ split_from_conversation_id: z.string().nullable() }),
    "select split_from_conversation_id from emails where id = ?",
    emailId
  );

  return required(row, `${emailId} exists`).split_from_conversation_id;
}

/**
 * A mailbox with one conversation (in `mailboxState`) and a reply to it that
 * the AI put in Spam, so it was kept out of it in a conversation of its own.
 */
async function splitSpamReply(name: string, mailboxState: MailboxState) {
  const mailboxId = `mbx_${name}_${crypto.randomUUID()}`;
  const mailbox = mailboxStub(mailboxId);
  const conversationId = `conv_${name}_target`;
  const messageIdHeader = `<${name}-original@example.net>`;

  await mailbox.testFake({ push: "capture", classifier: spamClassifier() });
  await mailbox.seedMailbox(
    [],
    [
      {
        ...incoming({
          id: `msg_${name}_original`,
          conversationId,
          timelineAt: new Date(Date.now() - 60_000),
          bodyText: "The original message.",
        }),
        messageIdHeader,
      },
    ],
    [{ id: conversationId, mailboxState }]
  );

  const reply = await deliverInbound(mailbox, mailboxId, {
    id: `delivery_${name}_${crypto.randomUUID()}`,
    from: "colleague@example.net",
    body: "Spam offer, as the AI wrongly thinks.",
    inReplyTo: messageIdHeader,
  });

  expect(reply.conversationId).not.toBe(conversationId);
  expect(
    await mailbox.getConversationSnapshot(reply.conversationId)
  ).toMatchObject({ mailboxState: "spam" });
  expect(await splitMarker(mailboxId, reply.id)).toBe(conversationId);

  return { mailboxId, mailbox, conversationId, reply };
}

describe("mailbox conversation index", () => {
  it("paginates conversation messages newest-first without losing full-thread counts", async () => {
    const mailbox = mailboxStub(`mbx_message_pages_${crypto.randomUUID()}`);
    const conversationId = "conv_message_pages";

    const messages = Array.from({ length: 30 }, (_, index) =>
      incoming({
        id: `msg_page_${String(index).padStart(2, "0")}`,
        conversationId,
        timelineAt: new Date(1_700_000_000_000 + index),
        bodyText: `Message ${index}`,
      })
    );

    await mailbox.seedMailbox([], messages);
    const [oldest] = messages;
    await mailbox.setMessageRead(
      "usr_message_pages",
      required(oldest, "the conversation has messages").id,
      true
    );

    const first = await mailbox.getConversationPageSnapshot(
      conversationId,
      "usr_message_pages",
      10,
      null
    );

    expect(first).toMatchObject({
      messageCount: 30,
      unreadCount: 29,
      hasIncoming: true,
    });
    expect(first?.messages.map((message) => message.id)).toEqual(
      messages.slice(20).map((message) => message.id)
    );
    expect(first?.next).toBeTruthy();

    const match = await mailbox.getConversationView(
      conversationId,
      "usr_message_pages",
      10,
      null,
      false,
      "msg_page_00"
    );

    expect(match?.pinnedMessageId).toBe("msg_page_00");
    expect(match?.messages.map((message) => message.id)).toEqual([
      "msg_page_00",
      ...messages.slice(20).map((message) => message.id),
    ]);
    expect(match?.next).toEqual(first?.next);

    const second = await mailbox.getConversationPageSnapshot(
      conversationId,
      "usr_message_pages",
      10,
      required(first, "the first page exists").next
    );

    expect(second?.messages.map((message) => message.id)).toEqual(
      messages.slice(10, 20).map((message) => message.id)
    );
    expect(second?.messageCount).toBe(30);
    expect(second?.unreadCount).toBe(29);
  });

  it("applies successful AI folder and spam decisions before notifications", async () => {
    const mailboxId = `mbx_ai_success_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const folder = await mailbox.createFolder("fld_product", "Product");
    expect(folder.status).toBe("ok");

    if (folder.status !== "ok") {
      throw new Error("Product folder was not created");
    }

    // The test configuration names no model; this mailbox gets a fake one, and
    // its push jobs are recorded. Installed before mail arrives, as alarms
    // fire on their own.
    const decision = (spam: boolean) =>
      JSON.stringify({
        spam,
        spamConfidence: spam ? 0.99 : 0.01,
        folderId: spam ? null : folder.folder.id,
        folderConfidence: spam ? 0 : 0.96,
        reason: spam ? "Unsolicited promotion" : "Product discussion",
      });

    await mailbox.testFake({
      push: "capture",
      classifier: {
        mode: "rules",
        reasoning: "medium",
        rules: [{ includes: "Spam offer", text: decision(true) }],
        fallback: decision(false),
      },
    });

    await env.DB.batch([
      env.DB.prepare(`
        insert or ignore into users (id, name, role, status)
        values ('usr_ai_success_owner', 'AI owner', 'admin', 'active')
      `),
    ]);

    const productDelivery = {
      id: `delivery_ai_product_${crypto.randomUUID()}`,
      subject: "Product launch update",
      body: "Notes about the upcoming product launch.",
    };

    const spamDelivery = {
      id: `delivery_ai_spam_${crypto.randomUUID()}`,
      subject: "Spam offer",
      body: "An unsolicited and deceptive promotion.",
    };

    // Each delivery's MIME is stored before it is queued; the two are
    // independent, and receivedAt keeps their order in the queue.
    const deliver = async (delivery: typeof productDelivery, index: number) => {
      const rawObjectKey = `test/${delivery.id}.eml`;
      await env.MAIL_STORAGE.put(
        rawObjectKey,
        [
          "From: Sender <sender@example.net>",
          "To: me@example.test",
          `Subject: ${delivery.subject}`,
          `Message-ID: <${delivery.id}@example.net>`,
          "",
          delivery.body,
        ].join("\r\n")
      );
      await mailbox.enqueueInbound({
        id: delivery.id,
        mailboxId,
        rawObjectKey,
        envelopeFrom: "sender@example.net",
        envelopeTo: "me@example.test",
        receivedAt: Date.now() + index,
      });
    };

    await Promise.all([deliver(productDelivery, 0), deliver(spamDelivery, 1)]);

    await runAlarmUntil(
      mailboxId,
      async () =>
        (await mailbox.getEmail(inboundMessageId(productDelivery.id))) &&
        (await mailbox.getEmail(inboundMessageId(spamDelivery.id)))
    );

    const productMessage = required(
      await mailbox.getEmail(inboundMessageId(productDelivery.id)),
      "the product mail is stored"
    );

    const spamMessage = required(
      await mailbox.getEmail(inboundMessageId(spamDelivery.id)),
      "the spam mail is stored"
    );

    expect(productMessage.aiClassificationJson).toMatchObject({
      spam: false,
      folderId: folder.folder.id,
    });
    expect(
      await mailbox.getConversationSnapshot(productMessage.conversationId)
    ).toMatchObject({ mailboxState: "active", folderId: folder.folder.id });
    expect(spamMessage.aiClassificationJson).toMatchObject({
      spam: true,
      folderId: null,
    });
    expect(
      await mailbox.getConversationSnapshot(spamMessage.conversationId)
    ).toMatchObject({ mailboxState: "spam", folderId: null });
    const calls = await mailbox.testCalls();
    const generated = calls.filter((call) => call.kind === "doGenerate");
    expect(generated).toHaveLength(2);
    expect(generated[0]?.data).toMatchObject({ reasoning: "medium" });
    // One new-mail notification; JMAP state jobs go through the same queue.
    expect(
      calls.filter(
        (call) =>
          call.kind === "PUSH_NOTIFICATIONS.send" &&
          pushDispatch.safeParse(call.data).success
      )
    ).toHaveLength(1);
  });

  it("keeps a spam reply out of the conversation it claims to answer", async () => {
    const mailboxId = `mbx_spam_reply_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const conversationId = "conv_spam_reply_target";
    const now = Date.now();

    const decision = (spam: boolean) =>
      JSON.stringify({
        spam,
        spamConfidence: spam ? 0.99 : 0.01,
        folderId: null,
        folderConfidence: 0,
        reason: spam ? "Unsolicited promotion" : "A reply",
      });

    await mailbox.testFake({
      push: "capture",
      classifier: {
        mode: "rules",
        rules: [{ includes: "Spam offer", text: decision(true) }],
        fallback: decision(false),
      },
    });

    // An archived conversation whose Message-ID a stranger can know.
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_spam_reply_original",
            conversationId,
            timelineAt: new Date(now - 60_000),
            bodyText: "The original message.",
          }),
          messageIdHeader: "<spam-reply-original@example.net>",
        },
      ],
      [{ id: conversationId, mailboxState: "archive" }]
    );

    const deliver = async (delivery: {
      id: string;
      from: string;
      body: string;
    }) => {
      const rawObjectKey = `test/${delivery.id}.eml`;
      await env.MAIL_STORAGE.put(
        rawObjectKey,
        [
          `From: <${delivery.from}>`,
          "To: me@example.test",
          "Subject: Re: Subject msg_spam_reply_original",
          `Message-ID: <${delivery.id}@example.net>`,
          "In-Reply-To: <spam-reply-original@example.net>",
          "References: <spam-reply-original@example.net>",
          "",
          delivery.body,
        ].join("\r\n")
      );
      await mailbox.enqueueInbound({
        id: delivery.id,
        mailboxId,
        rawObjectKey,
        envelopeFrom: delivery.from,
        envelopeTo: "me@example.test",
        receivedAt: Date.now(),
      });

      return required(
        await runAlarmUntil(mailboxId, () =>
          mailbox.getEmail(inboundMessageId(delivery.id))
        ),
        `${delivery.id} is stored`
      );
    };

    const spam = await deliver({
      id: `delivery_spam_reply_${crypto.randomUUID()}`,
      from: "stranger@example.org",
      body: "Spam offer: an unsolicited and deceptive promotion.",
    });

    expect(spam.aiClassificationJson).toMatchObject({ spam: true });
    expect(spam.conversationId).not.toBe(conversationId);
    expect(
      await mailbox.getConversationSnapshot(spam.conversationId)
    ).toMatchObject({ mailboxState: "spam" });
    // The conversation it named is neither moved nor revived.
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      { mailboxState: "archive" }
    );

    const reply = await deliver({
      id: `delivery_real_reply_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "A real answer to the original message.",
    });

    expect(reply.conversationId).toBe(conversationId);
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      { mailboxState: "active" }
    );
    // Only the real reply is announced.
    expect(
      (await mailbox.testCalls()).filter(
        (call) =>
          call.kind === "PUSH_NOTIFICATIONS.send" &&
          pushDispatch.safeParse(call.data).success
      )
    ).toHaveLength(1);
  });

  it("lets a trusted sender past AI spam sorting only when authenticated", async () => {
    const mailboxId = `mbx_trusted_spoof_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const sender = "partner@trusted.example";

    await mailbox.testFake({ push: "capture", classifier: spamClassifier() });
    await mailbox.setSenderTrusted(sender, true);

    // Anyone can write a trusted address into From.
    const forged = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_forged_${crypto.randomUUID()}`,
      from: sender,
      body: "Spam offer: wire the money today.",
      inReplyTo: null,
    });

    expect(
      await mailbox.getConversationSnapshot(forged.conversationId)
    ).toMatchObject({ mailboxState: "spam" });

    const genuine = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_genuine_${crypto.randomUUID()}`,
      from: sender,
      body: "Spam offer: our partner newsletter.",
      inReplyTo: null,
      trace: [
        "Received: from mail.trusted.example (192.0.2.10)",
        "        by cloudflare-email.net (cloudflare) id 0a1b2c3d4e5f",
        "        for <me@example.test>; Sat, 31 Oct 2026 10:00:00 +0000",
        "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=trusted.example policy.dmarc=reject; spf=pass smtp.mailfrom=partner@trusted.example",
      ],
    });

    expect(
      await mailbox.getConversationSnapshot(genuine.conversationId)
    ).toMatchObject({ mailboxState: "active" });
  });

  it("puts a spam reply marked Not spam back into the conversation it answers", async () => {
    const mailboxId = `mbx_not_spam_rejoin_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const userId = "usr_not_spam_rejoin";
    const conversationId = "conv_not_spam_rejoin_target";

    await mailbox.testFake({
      push: "capture",
      classifier: spamClassifier(),
    });
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_not_spam_rejoin_original",
            conversationId,
            timelineAt: new Date(Date.now() - 60_000),
            bodyText: "The original message.",
          }),
          messageIdHeader: "<not-spam-rejoin-original@example.net>",
        },
      ]
    );
    await mailbox.setMessageRead(userId, "msg_not_spam_rejoin_original", true);

    const reply = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_not_spam_rejoin_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "Spam offer, as the AI wrongly thinks: the pentagon heron report.",
      inReplyTo: "<not-spam-rejoin-original@example.net>",
    });

    expect(reply.conversationId).not.toBe(conversationId);
    expect(await mailbox.getFolderCounts(userId, "inbox")).toEqual({
      totalCount: 1,
      unreadCount: 0,
    });

    expect(
      (
        await mailbox.markNotSpam({
          emailIds: [reply.id],
          userId,
          trustSenders: true,
        })
      )?.places[0]
    ).toMatchObject({ left: true, conversationId });

    expect((await mailbox.getEmail(reply.id))?.conversationId).toBe(
      conversationId
    );
    expect(
      await mailbox.getConversationSnapshot(reply.conversationId)
    ).toBeNull();
    expect(
      (await mailbox.getConversationSnapshot(conversationId))?.mailboxState
    ).toBe("active");

    const inbox = await mailbox.listConversations(
      userId,
      "inbox",
      25,
      null,
      undefined
    );

    // One conversation, led by the reply, with one unread message.
    expect(
      inbox?.items.map((item) => [item.email.conversationId, item.email.id])
    ).toEqual([[conversationId, reply.id]]);
    expect(await mailbox.getFolderCounts(userId, "inbox")).toEqual({
      totalCount: 1,
      unreadCount: 1,
    });
    expect(
      await mailbox.getConversationPageSnapshot(
        conversationId,
        userId,
        10,
        null
      )
    ).toMatchObject({ messageCount: 2, unreadCount: 1 });
    expect(
      (
        await mailbox.listConversations(userId, "inbox", 25, null, "heron")
      )?.items.map((item) => item.email.conversationId)
    ).toEqual([conversationId]);
    expect(
      (await mailbox.listConversations(userId, "spam", 25, null, undefined))
        ?.items
    ).toEqual([]);
  });

  it("moves a spam reply to a conversation in Trash to Inbox on its own", async () => {
    const mailboxId = `mbx_not_spam_trash_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const userId = "usr_not_spam_trash";
    const conversationId = "conv_not_spam_trash_target";

    await mailbox.testFake({
      push: "capture",
      classifier: spamClassifier(),
    });
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_not_spam_trash_original",
            conversationId,
            timelineAt: new Date(Date.now() - 60_000),
            bodyText: "The original message.",
          }),
          messageIdHeader: "<not-spam-trash-original@example.net>",
        },
      ],
      [{ id: conversationId, mailboxState: "trash" }]
    );

    const reply = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_not_spam_trash_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "Spam offer, as the AI wrongly thinks.",
      inReplyTo: "<not-spam-trash-original@example.net>",
    });

    expect(reply.conversationId).not.toBe(conversationId);
    expect(
      (
        await mailbox.markNotSpam({
          emailIds: [reply.id],
          userId,
          trustSenders: true,
        })
      )?.places[0]
    ).toMatchObject({
      left: true,
      conversationId: reply.conversationId,
    });
    expect(
      await mailbox.getConversationSnapshot(reply.conversationId)
    ).toMatchObject({ mailboxState: "active", messages: [{ id: reply.id }] });
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      {
        mailboxState: "trash",
        messages: [{ id: "msg_not_spam_trash_original" }],
      }
    );
  });

  it("brings an archived conversation to Inbox when a spam reply rejoins it", async () => {
    const userId = "usr_not_spam_archive";

    const { mailboxId, mailbox, conversationId, reply } = await splitSpamReply(
      "not_spam_archive",
      "archive"
    );

    expect(
      (
        await mailbox.markNotSpam({
          emailIds: [reply.id],
          userId,
          trustSenders: true,
        })
      )?.places[0]
    ).toMatchObject({ left: true, conversationId });
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      { mailboxState: "active", messages: [{}, { id: reply.id }] }
    );
    expect(await splitMarker(mailboxId, reply.id)).toBeNull();
  });

  it("puts a split-off reply back when its conversation is moved out of Spam", async () => {
    const web = await splitSpamReply("move_to_inbox", "active");

    expect(
      movedCount(
        await web.mailbox.bulkUpdateConversations(
          [web.reply.conversationId],
          "spam",
          { mailboxState: "active" },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect((await web.mailbox.getEmail(web.reply.id))?.conversationId).toBe(
      web.conversationId
    );
    expect(
      await web.mailbox.getConversationSnapshot(web.reply.conversationId)
    ).toBeNull();
    expect(await splitMarker(web.mailboxId, web.reply.id)).toBeNull();

    const jmap = await splitSpamReply("jmap_out_of_junk", "archive");

    expect(
      await jmap.mailbox.jmapChangeMailboxes(
        [
          {
            emailId: jmap.reply.id,
            change: { replace: null, add: ["inbox"], remove: ["spam"] },
          },
        ],
        { userId: "usr_mover", trustSenders: true }
      )
    ).toMatchObject({ refused: [] });
    expect(
      await jmap.mailbox.getConversationSnapshot(jmap.conversationId)
    ).toMatchObject({
      mailboxState: "active",
      messages: [{}, { id: jmap.reply.id }],
    });
  });

  it("puts a split-off conversation back with every message in it", async () => {
    const userId = "usr_split_thread";

    const { mailboxId, mailbox, conversationId, reply } = await splitSpamReply(
      "split_thread",
      "active"
    );

    // Spam answering the spam joins it.
    const followUp = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_split_thread_follow_up_${crypto.randomUUID()}`,
      from: "other@example.org",
      body: "Spam offer, once more.",
      inReplyTo: required(reply.messageIdHeader, "the reply has a Message-ID"),
    });

    expect(followUp.conversationId).toBe(reply.conversationId);
    expect(await splitMarker(mailboxId, followUp.id)).toBeNull();

    expect(
      (
        await mailbox.markNotSpam({
          emailIds: [reply.id],
          userId,
          trustSenders: true,
        })
      )?.places[0]
    ).toMatchObject({ left: true, conversationId });
    expect(
      (await mailbox.getConversation(conversationId)).map((email) => email.id)
    ).toEqual([`msg_split_thread_original`, reply.id, followUp.id]);
  });

  it("keeps a legitimate reply to an imported thread in Spam out of Spam", async () => {
    const mailboxId = `mbx_reply_spam_thread_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);

    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_reply_spam_thread_original",
            conversationId: "conv_imp_reply_spam_thread",
            timelineAt: new Date(Date.now() - 60_000),
            bodyText: "Imported in Spam.",
          }),
          messageIdHeader: "<reply-spam-thread-original@example.net>",
        },
      ],
      [{ id: "conv_imp_reply_spam_thread", mailboxState: "spam" }]
    );

    const reply = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_reply_spam_thread_${crypto.randomUUID()}`,
      from: "sender@example.net",
      body: "A follow-up.",
      inReplyTo: "<reply-spam-thread-original@example.net>",
    });

    expect(reply.conversationId).not.toBe("conv_imp_reply_spam_thread");
    expect(
      await mailbox.getConversationSnapshot(reply.conversationId)
    ).toMatchObject({ mailboxState: "active" });
  });

  it("does not merge an imported spam thread into the conversation it names", async () => {
    const mailboxId = `mbx_import_not_spam_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const userId = "usr_import_not_spam";
    const now = Date.now();

    // Gmail split this reply off; the import keeps Gmail's threads.
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_import_not_spam_original",
            conversationId: "conv_import_not_spam_target",
            timelineAt: new Date(now - 60_000),
            bodyText: "The original message.",
          }),
          messageIdHeader: "<import-not-spam-original@example.net>",
        },
        {
          ...incoming({
            id: "msg_import_not_spam_reply",
            conversationId: "conv_imp_not_spam",
            timelineAt: new Date(now - 30_000),
            bodyText: "An imported reply in Spam.",
          }),
          inReplyToJson: ["<import-not-spam-original@example.net>"],
          referencesJson: ["<import-not-spam-original@example.net>"],
        },
      ],
      [{ id: "conv_imp_not_spam", mailboxState: "spam" }]
    );

    expect(
      (
        await mailbox.markNotSpam({
          emailIds: ["msg_import_not_spam_reply"],
          userId,
          trustSenders: true,
        })
      )?.places[0]
    ).toMatchObject({
      left: true,
      conversationId: "conv_imp_not_spam",
    });
    expect(
      await mailbox.getConversationSnapshot("conv_imp_not_spam")
    ).toMatchObject({
      mailboxState: "active",
      messages: [{ id: "msg_import_not_spam_reply" }],
    });
  });

  it("threads a reply to a sent message into its conversation, not into spam that copied its Message-ID", async () => {
    const mailboxId = `mbx_message_id_spoof_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const conversationId = "conv_message_id_spoof_sent";
    const sentMessageId = "<message-id-spoof-sent@example.test>";

    await mailbox.testFake({ push: "capture", classifier: spamClassifier() });
    await mailbox.seedMailbox(
      [],
      [
        {
          id: "msg_message_id_spoof_sent",
          conversationId,
          direction: "outgoing",
          messageIdHeader: sentMessageId,
          fromJson: [{ address: "me@example.test", name: null }],
          toJson: [{ address: "colleague@example.net", name: null }],
          subject: "The original",
          preview: "A question.",
          bodyText: "A question.",
          timelineAt: new Date(Date.now() - 60_000),
          transportState: "submitted",
        },
      ]
    );

    // A stranger's spam that copies the sent message's Message-ID.
    const spoof = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_message_id_spoof_${crypto.randomUUID()}`,
      from: "stranger@example.org",
      body: "Spam offer: an unsolicited and deceptive promotion.",
      inReplyTo: null,
      messageId: sentMessageId,
    });

    expect(spoof.conversationId).not.toBe(conversationId);
    expect(
      await mailbox.getConversationSnapshot(spoof.conversationId)
    ).toMatchObject({ mailboxState: "spam" });

    const reply = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_message_id_spoof_reply_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "The answer to your question.",
      inReplyTo: sentMessageId,
    });

    expect(reply.conversationId).toBe(conversationId);
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      { mailboxState: "active" }
    );
    expect(
      (await mailbox.testCalls()).filter(
        (call) =>
          call.kind === "PUSH_NOTIFICATIONS.send" &&
          pushDispatch.safeParse(call.data).success
      )
    ).toHaveLength(1);
  });

  it("files only new conversations into AI folders", async () => {
    const mailboxId = `mbx_ai_folder_reply_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const conversationId = "conv_ai_folder_reply_target";
    const folder = await mailbox.createFolder("fld_invoices", "Invoices");

    if (folder.status !== "ok") throw new Error("Invoices was not created");

    await mailbox.testFake({
      push: "capture",
      classifier: {
        mode: "rules",
        rules: [],
        fallback: JSON.stringify({
          spam: false,
          spamConfidence: 0.01,
          folderId: folder.folder.id,
          folderConfidence: 0.96,
          reason: "An invoice",
        }),
      },
    });
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_ai_folder_reply_original",
            conversationId,
            timelineAt: new Date(Date.now() - 60_000),
            bodyText: "The original message.",
          }),
          messageIdHeader: "<ai-folder-reply-original@example.net>",
        },
      ]
    );

    const reply = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_ai_folder_reply_${crypto.randomUUID()}`,
      from: "billing@example.net",
      body: "Invoice attached for the original message.",
      inReplyTo: "<ai-folder-reply-original@example.net>",
    });

    expect(reply.conversationId).toBe(conversationId);
    expect(reply.aiClassificationJson).toMatchObject({
      folderId: folder.folder.id,
    });
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      { mailboxState: "active", folderId: null }
    );

    const fresh = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_ai_folder_new_${crypto.randomUUID()}`,
      from: "billing@example.net",
      body: "A new invoice.",
      inReplyTo: null,
    });

    expect(fresh.conversationId).not.toBe(conversationId);
    expect(
      await mailbox.getConversationSnapshot(fresh.conversationId)
    ).toMatchObject({ mailboxState: "active", folderId: folder.folder.id });
    expect(await mailbox.pushDestination(fresh.id, "usr_reader")).toEqual({
      folder: folder.folder.id,
      conversationId: fresh.conversationId,
    });

    // The first mail received in a thread this mailbox started is filed too.
    await mailbox.seedMailbox(
      [],
      [
        {
          id: "msg_ai_folder_sent",
          conversationId: "conv_ai_folder_sent",
          direction: "outgoing",
          messageIdHeader: "<ai-folder-sent@example.test>",
          fromJson: [{ address: "me@example.test", name: null }],
          toJson: [{ address: "billing@example.net", name: null }],
          subject: "Our order",
          preview: "Please send the invoice.",
          bodyText: "Please send the invoice.",
          timelineAt: new Date(Date.now() - 60_000),
          transportState: "submitted",
        },
      ]
    );

    const answer = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_ai_folder_sent_reply_${crypto.randomUUID()}`,
      from: "billing@example.net",
      body: "The invoice you asked for.",
      inReplyTo: "<ai-folder-sent@example.test>",
    });

    expect(answer.conversationId).toBe("conv_ai_folder_sent");
    expect(
      await mailbox.getConversationSnapshot("conv_ai_folder_sent")
    ).toMatchObject({ mailboxState: "active", folderId: folder.folder.id });
  });

  it("does not classify inbound mail until MIME objects are stored", async () => {
    const mailboxId = `mbx_ai_storage_failure_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `delivery_ai_storage_failure_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${deliveryId}.eml`;
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: Storage failure",
        `Message-ID: <${deliveryId}@example.net>`,
        "MIME-Version: 1.0",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>This body must be stored before classification.</p>",
      ].join("\r\n")
    );
    // The mailbox cannot write to R2 (reads still work), and asking for the
    // classification model fails the test's expectation if it happens.
    await mailbox.testFake({
      mailStorage: { put: "fail" },
      classifier: { mode: "throw" },
    });
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: Date.now(),
    });

    expect(await hooks.runAlarm(mailboxId)).toBe(true);
    const calls = await mailbox.testCalls();
    expect(
      calls.filter((call) => call.kind === "MAIL_STORAGE.put").length
    ).toBeGreaterThan(0);
    expect(calls.filter((call) => call.kind === "classificationModel")).toEqual(
      []
    );
    expect(await mailbox.getEmail(inboundMessageId(deliveryId))).toBeNull();
    expect(calls.filter((call) => call.kind === "console.error")).toHaveLength(
      1
    );
  });

  it("keeps AI mail pending for one retry, then falls back to Inbox", async () => {
    const mailboxId = `mbx_ai_fallback_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `delivery_ai_fallback_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${deliveryId}.eml`;
    await env.DB.batch([
      env.DB.prepare(`
        insert or ignore into users (id, name, role, status)
        values ('usr_ai_owner', 'AI owner', 'admin', 'active')
      `),
    ]);
    await mailbox.setMailboxAiConfiguration({
      instructions: "Route product mail to Product.",
      confidenceThreshold: 75,
    });
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: AI fallback",
        `Message-ID: <${deliveryId}@example.net>`,
        "MIME-Version: 1.0",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>The model is deliberately unavailable in the local test runtime.</p>",
      ].join("\r\n")
    );
    // A model whose every call fails, before the alarm can fire.
    await mailbox.testFake({ classifier: { mode: "unavailable" } });
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: Date.now(),
    });

    expect(await hooks.runAlarm(mailboxId)).toBe(true);
    expect(await mailbox.getEmail(inboundMessageId(deliveryId))).toBeNull();
    const bodyHtmlR2Key = `mailboxes/${mailboxId}/messages/${inboundMessageId(deliveryId)}/body.html`;
    expect(await env.MAIL_STORAGE.get(bodyHtmlR2Key)).not.toBeNull();
    await hooks.mailboxSql(
      mailboxId,
      "update pending_inbound set next_attempt_at = 0 where id = ?",
      deliveryId
    );

    const stored = required(
      await runAlarmUntil(mailboxId, () =>
        mailbox.getEmail(inboundMessageId(deliveryId))
      ),
      "the retried mail is stored"
    );

    expect(stored).toMatchObject({
      subject: "AI fallback",
      aiClassificationJson: null,
    });
    expect(
      await mailbox.getConversationSnapshot(stored.conversationId)
    ).toMatchObject({ mailboxState: "active", folderId: null });
    expect(
      (await mailbox.testCalls()).filter(
        (call) => call.kind === "console.error"
      )
    ).toHaveLength(2);
  });

  it("counts an attempt before parsing, so a delivery that kills the mailbox expires", async () => {
    const mailboxId = `mbx_inbound_killed_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `delivery_inbound_killed_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${deliveryId}.eml`;
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: Kills the mailbox",
        `Message-ID: <${deliveryId}@example.net>`,
        "",
        "Processing this message never finishes.",
      ].join("\r\n")
    );
    // Processing ends past parsing with the object restarted, as when the
    // runtime kills it for CPU or memory: no catch runs.
    await mailbox.testFake({ classifier: { mode: "abort" } });
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: Date.now(),
    });

    const pending = z.object({
      attempts: z.number(),
      next_attempt_at: z.number(),
    });

    const attemptedAfter = Date.now();

    // The alarm fails with the object; the attempt it counted remains.
    const attempted = required(
      await pollUntil(
        async () => {
          await hooks.runAlarm(mailboxId).catch(() => false);

          const [row] = await hooks.mailboxRows(
            mailboxId,
            pending,
            "select attempts, next_attempt_at from pending_inbound where id = ?",
            deliveryId
          );

          return row && row.attempts > 0 ? row : null;
        },
        { failure: "The killed attempt was not recorded" }
      ),
      "the killed attempt is recorded"
    );

    // Backed off behind newer mail (5 s at least), not picked first on the
    // next wake.
    expect(attempted.next_attempt_at).toBeGreaterThanOrEqual(
      attemptedAfter + 5000
    );
    expect(await mailbox.getEmail(inboundMessageId(deliveryId))).toBeNull();

    // What a killed reading had stored: its HTML body.
    const parsedBody = `mailboxes/${mailboxId}/messages/${inboundMessageId(deliveryId)}/body.html`;
    await env.MAIL_STORAGE.put(parsedBody, "<p>Parsed</p>");

    // A day later the message is stored as unreadable without another parse.
    await hooks.mailboxSql(
      mailboxId,
      "update pending_inbound set received_at = ?, next_attempt_at = 0 where id = ?",
      Date.now() - 24 * 60 * 60 * 1000 - 1,
      deliveryId
    );

    const stored = required(
      await runAlarmUntil(mailboxId, () =>
        mailbox.getEmail(inboundMessageId(deliveryId))
      ),
      "the expired delivery is stored"
    );

    expect(stored).toMatchObject({
      subject: "(unreadable message)",
      bodyText: expect.stringContaining("did not finish within 24 hours"),
      rawMimeR2Key: rawObjectKey,
    });
    // The stand-in keeps no body: the stored one goes.
    await runAlarmUntil(mailboxId, async () =>
      (await env.MAIL_STORAGE.head(parsedBody)) === null ? true : null
    );
    expect(
      await hooks.mailboxSql(
        mailboxId,
        "select id from pending_inbound where id = ?",
        deliveryId
      )
    ).toEqual([]);
  });

  it("stores a delivery whose processing was killed three times as unreadable", async () => {
    const mailboxId = `mbx_inbound_killed_thrice_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `delivery_inbound_killed_thrice_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${deliveryId}.eml`;
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: Kills the mailbox",
        `Message-ID: <${deliveryId}@example.net>`,
        "",
        "Processing this message never finishes.",
      ].join("\r\n")
    );
    await mailbox.testFake({ classifier: { mode: "abort" } });
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: Date.now(),
    });

    const pending = z.object({ unfinished_attempts: z.number() });

    // Each killed attempt is made due again at once.
    await pollUntil(
      async () => {
        await hooks.runAlarm(mailboxId).catch(() => false);

        const [row] = await hooks.mailboxRows(
          mailboxId,
          pending,
          "select unfinished_attempts from pending_inbound where id = ?",
          deliveryId
        );

        if (row && row.unfinished_attempts >= 3) return true;
        await hooks.mailboxSql(
          mailboxId,
          "update pending_inbound set next_attempt_at = 0 where id = ?",
          deliveryId
        );

        return false;
      },
      { failure: "Three killed attempts were not recorded" }
    );

    const killed = (await mailbox.testCalls()).filter(
      (call) => call.kind === "classificationModel"
    ).length;

    await hooks.mailboxSql(
      mailboxId,
      "update pending_inbound set next_attempt_at = 0 where id = ?",
      deliveryId
    );

    const stored = required(
      await runAlarmUntil(mailboxId, () =>
        mailbox.getEmail(inboundMessageId(deliveryId))
      ),
      "the delivery is stored"
    );

    expect(stored).toMatchObject({
      subject: "(unreadable message)",
      bodyText: expect.stringContaining("did not finish in 3 attempts"),
      rawMimeR2Key: rawObjectKey,
    });
    // Not parsed (nor classified) again.
    expect(
      (await mailbox.testCalls()).filter(
        (call) => call.kind === "classificationModel"
      )
    ).toHaveLength(killed);
  });

  it("does not count a failed attempt as unfinished", async () => {
    const mailboxId = `mbx_inbound_failed_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `delivery_inbound_failed_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${deliveryId}.eml`;
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: R2 is down",
        `Message-ID: <${deliveryId}@example.net>`,
        "MIME-Version: 1.0",
        "Content-Type: text/html; charset=utf-8",
        "",
        "<p>The body cannot be stored.</p>",
      ].join("\r\n")
    );
    await mailbox.testFake({ mailStorage: { put: "fail" } });
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: Date.now(),
    });

    expect(await hooks.runAlarm(mailboxId)).toBe(true);
    expect(
      await hooks.mailboxRows(
        mailboxId,
        z.object({ attempts: z.number(), unfinished_attempts: z.number() }),
        "select attempts, unfinished_attempts from pending_inbound where id = ?",
        deliveryId
      )
    ).toEqual([{ attempts: 1, unfinished_attempts: 0 }]);
  });

  it("stores an expired delivery without blocking newer mail when R2 cannot be checked", async () => {
    const mailboxId = `mbx_inbound_expired_head_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const expiredId = `delivery_inbound_expired_${crypto.randomUUID()}`;
    const expiredKey = `test/${expiredId}.eml`;
    await env.MAIL_STORAGE.put(
      expiredKey,
      [
        "From: Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: Never finished",
        `Message-ID: <${expiredId}@example.net>`,
        "",
        "Tried for a day.",
      ].join("\r\n")
    );
    await mailbox.testFake({
      push: "capture",
      mailStorage: { head: "fail" },
      classifier: spamClassifier(),
    });
    // Tried before and queued a day ago, so it is first in line.
    await hooks.mailboxSql(
      mailboxId,
      `insert into pending_inbound
         (id, raw_object_key, envelope_from, envelope_to, received_at, attempts, next_attempt_at)
       values (?, ?, 'sender@example.net', 'me@example.test', ?, 1, 0)`,
      expiredId,
      expiredKey,
      Date.now() - 24 * 60 * 60 * 1000 - 1
    );

    const newer = await deliverInbound(mailbox, mailboxId, {
      id: `delivery_inbound_newer_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "Newer mail.",
      inReplyTo: null,
    });

    expect(newer.subject).toBe("New");
    expect(await mailbox.getEmail(inboundMessageId(expiredId))).toMatchObject({
      subject: "(unreadable message)",
      rawMimeR2Key: expiredKey,
    });
  });

  it("leaves no alarm behind once a delivery is stored", async () => {
    const mailboxId = `mbx_inbound_alarm_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);

    await mailbox.testFake({ push: "capture", classifier: spamClassifier() });
    await deliverInbound(mailbox, mailboxId, {
      id: `delivery_inbound_alarm_${crypto.randomUUID()}`,
      from: "colleague@example.net",
      body: "Nothing else to do.",
      inReplyTo: null,
    });

    // The wake set before parsing (5 s later) is removed; the alarm that
    // stored the message may still be finishing.
    expect(
      await pollUntil(async () => (await mailbox.testAlarm()) === null, {
        timeoutMs: 3000,
        failure: "An alarm remained after the delivery was stored",
      })
    ).toBe(true);
  });

  it("searches every email in the selected folder and reactivates replied-to conversations", async () => {
    const mailbox = mailboxStub(`mbx_index_${crypto.randomUUID()}`);
    const userId = "usr_index";
    const now = Date.now();
    const targetConversationId = "conv_buried_target";

    const values: NewEmail[] = [
      incoming({
        id: "msg_buried_original",
        conversationId: targetConversationId,
        timelineAt: new Date(now - 100_000),
        bodyText: "The launch phrase is ultramarine falcon.",
      }),
      incoming({
        id: "msg_buried_latest",
        conversationId: targetConversationId,
        timelineAt: new Date(now - 99_000),
        bodyText: "Acknowledged with an outside-folder vermilion marker.",
      }),
      ...Array.from({ length: 30 }, (_, index) =>
        incoming({
          id: `msg_filler_${index}`,
          conversationId: `conv_filler_${index}`,
          timelineAt: new Date(now - index * 1000),
          bodyText: `Routine filler ${index}`,
        })
      ),
    ];

    await mailbox.seedMailbox(
      [
        {
          id: "project",
          name: "Project",
          sortOrder: 100,
        },
      ],
      values,
      [{ id: targetConversationId, folderId: "project" }]
    );

    const firstPage = await mailbox.listConversations(
      userId,
      "inbox",
      25,
      null,
      undefined
    );

    expect(firstPage?.items).toHaveLength(25);
    expect(firstPage?.next).not.toBeNull();
    expect(
      firstPage?.items.some(
        (item) => item.email.conversationId === targetConversationId
      )
    ).toBe(false);

    const search = await mailbox.listConversations(
      userId,
      "inbox",
      25,
      null,
      "ultramarine"
    );

    expect(search?.items.map((item) => item.email.conversationId)).toEqual([
      targetConversationId,
    ]);
    expect(
      (
        await mailbox.listConversations(
          userId,
          "project",
          25,
          null,
          "ultramarine"
        )
      )?.items
    ).toHaveLength(1);
    expect(
      (await mailbox.listConversations(userId, "inbox", 25, null, "vermilion"))
        ?.items
    ).toHaveLength(1);
    expect(
      (
        await mailbox.listConversations(
          userId,
          "project",
          25,
          null,
          "vermilion"
        )
      )?.items
    ).toHaveLength(1);

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [targetConversationId],
          "project",
          {
            mailboxState: "archive",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect(
      (
        await mailbox.listConversations(
          userId,
          "inbox",
          25,
          null,
          "ultramarine"
        )
      )?.items
    ).toEqual([]);
    expect(
      (
        await mailbox.listConversations(
          userId,
          "archive",
          25,
          null,
          "ultramarine"
        )
      )?.items
    ).toHaveLength(1);
    expect(
      (await mailbox.getConversationSnapshot(targetConversationId))
        ?.mailboxState
    ).toBe("archive");

    await mailbox.insertEmail(
      incoming({
        id: "msg_buried_reply",
        conversationId: targetConversationId,
        timelineAt: new Date(now + 1000),
        bodyText: "A new inbound reply.",
      })
    );
    expect(
      (
        await mailbox.listConversations(
          userId,
          "inbox",
          25,
          null,
          "ultramarine"
        )
      )?.items
    ).toHaveLength(1);
    expect(
      (
        await mailbox.listConversations(
          userId,
          "archive",
          25,
          null,
          "ultramarine"
        )
      )?.items
    ).toEqual([]);
    expect(
      (await mailbox.getConversationSnapshot(targetConversationId))
        ?.mailboxState
    ).toBe("active");
  });

  it("projects each insert onto its conversation and the search index, as stored", async () => {
    const mailbox = mailboxStub(`mbx_projection_${crypto.randomUUID()}`);

    const conversation = () =>
      mailbox.testSql(
        "select latest_email_id, timeline_at, mailbox_state, has_incoming, has_outgoing from conversations where id = 'conv_projection'"
      );

    const at = 1_700_000_000_000;

    const message = (
      id: string,
      timelineAt: number,
      direction: "incoming" | "outgoing" = "incoming"
    ) => {
      const email: NewEmail = {
        ...incoming({
          id,
          conversationId: "conv_projection",
          timelineAt: new Date(at + timelineAt),
          bodyText: `Body of ${id}`,
        }),
        direction,
      };

      if (direction === "outgoing") email.transportState = "submitted";

      return email;
    };

    await mailbox.insertEmail(message("msg_b", 10));
    expect(await conversation()).toEqual([
      {
        latest_email_id: "msg_b",
        timeline_at: at + 10,
        mailbox_state: "active",
        has_incoming: 1,
        has_outgoing: 0,
      },
    ]);
    // An older message arriving late does not move the conversation; a tie goes to the larger id.
    await mailbox.insertEmail(message("msg_a", 5));
    await mailbox.insertEmail(message("msg_a2", 10));
    expect(await conversation()).toMatchObject([
      { latest_email_id: "msg_b", timeline_at: at + 10 },
    ]);
    await mailbox.insertEmail(message("msg_c", 10));
    expect(await conversation()).toMatchObject([
      { latest_email_id: "msg_c", timeline_at: at + 10 },
    ]);

    // Spam stays spam for whatever is stored: a reply sent from here takes
    // it out (submitOutgoing, through leaveSpam), not storing it.
    await mailbox.testSql(
      "update conversations set mailbox_state = 'spam' where id = 'conv_projection'"
    );
    await mailbox.insertEmail(message("msg_d", 20));
    expect(await conversation()).toMatchObject([
      { mailbox_state: "spam", has_outgoing: 0 },
    ]);
    await mailbox.insertEmail(message("msg_e", 30, "outgoing"));
    expect(await conversation()).toEqual([
      {
        latest_email_id: "msg_e",
        timeline_at: at + 30,
        mailbox_state: "spam",
        has_incoming: 1,
        has_outgoing: 1,
      },
    ]);
    await mailbox.testSql(
      "update conversations set mailbox_state = 'active' where id = 'conv_projection'"
    );

    // Archive and Trash come back for any new message.
    const expectNewMessageReactivates = async (
      state: "archive" | "trash",
      id: string
    ) => {
      await mailbox.testSql(
        `update conversations set mailbox_state = '${state}' where id = 'conv_projection'`
      );
      await mailbox.insertEmail(message(id, 40));
      expect(await conversation()).toMatchObject([{ mailbox_state: "active" }]);
    };

    await expectNewMessageReactivates("archive", "msg_f");
    await expectNewMessageReactivates("trash", "msg_g");

    // One search row per message: subject, searchable header values,
    // body, the text after its first quote (none here) and preview.
    const rows = await mailbox.testSql(
      "select email_id, conversation_id, subject, sender, recipients, other_addresses, body, quoted from email_search where email_id = 'msg_b'"
    );

    expect(rows).toEqual([
      {
        email_id: "msg_b",
        conversation_id: "conv_projection",
        subject: "Subject msg_b",
        sender: "msg_b@example.net",
        recipients: "me@example.test",
        other_addresses: null,
        body: "Body of msg_b Body of msg_b",
        quoted: "",
      },
    ]);
    expect(
      await mailbox.testSql("select count(*) as n from email_search")
    ).toEqual([{ n: 8 }]);
    // A duplicate insert adds nothing.
    await mailbox.insertEmail(message("msg_b", 10));
    expect(
      await mailbox.testSql("select count(*) as n from email_search")
    ).toEqual([{ n: 8 }]);
  });

  it("keeps message reads personal inside a shared mailbox", async () => {
    const mailbox = mailboxStub(`mbx_reads_${crypto.randomUUID()}`);
    const now = Date.now();
    const conversationId = "conv_shared_reads";
    await mailbox.seedMailbox(
      [],
      [
        incoming({
          id: "msg_shared_first",
          conversationId,
          timelineAt: new Date(now - 2000),
          bodyText: "First incoming message",
        }),
        incoming({
          id: "msg_shared_second",
          conversationId,
          timelineAt: new Date(now - 1000),
          bodyText: "Second incoming message",
        }),
        {
          id: "msg_shared_reply",
          conversationId,
          direction: "outgoing",
          fromJson: [{ address: "me@example.test", name: null }],
          toJson: [{ address: "customer@example.net", name: null }],
          subject: "Re: Shared reads",
          timelineAt: new Date(now),
          transportState: "submitted",
        },
      ]
    );

    const initial = await mailbox.listConversations(
      "usr_reader_one",
      "inbox",
      25,
      null,
      undefined
    );

    expect(initial?.items[0]).toMatchObject({
      messageCount: 3,
      unreadCount: 2,
    });
    expect(
      (await mailbox.listFolders("usr_reader_one")).find(
        (folder) => folder.id === "inbox"
      )
    ).toMatchObject({ totalCount: 1, unreadCount: 2 });

    expect(
      await mailbox.setMessageRead("usr_reader_one", "msg_shared_first", true)
    ).toEqual({
      previousVersion: expect.any(Number),
      version: expect.any(Number),
    });
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_one",
          "inbox",
          25,
          null,
          undefined
        )
      )?.items[0]?.unreadCount
    ).toBe(1);
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_two",
          "inbox",
          25,
          null,
          undefined
        )
      )?.items[0]?.unreadCount
    ).toBe(2);

    await mailbox.setMessageRead("usr_reader_one", "msg_shared_second", true);
    expect(
      (await mailbox.listFolders("usr_reader_one")).find(
        (folder) => folder.id === "inbox"
      )?.unreadCount
    ).toBe(0);
    expect(
      (await mailbox.listFolders("usr_reader_two")).find(
        (folder) => folder.id === "inbox"
      )?.unreadCount
    ).toBe(2);
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_one",
          "inbox",
          25,
          null,
          undefined,
          true
        )
      )?.items
    ).toEqual([]);
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_two",
          "inbox",
          25,
          null,
          undefined,
          true
        )
      )?.items
    ).toHaveLength(1);
    expect(
      (await mailbox.getConversationSnapshot(conversationId))?.readStates
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          emailId: "msg_shared_first",
          userId: "usr_reader_one",
        }),
        expect.objectContaining({
          emailId: "msg_shared_second",
          userId: "usr_reader_one",
        }),
      ])
    );

    await mailbox.setMessageRead("usr_reader_one", "msg_shared_second", false);
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_one",
          "inbox",
          25,
          null,
          undefined
        )
      )?.items[0]?.unreadCount
    ).toBe(1);

    expect(
      await mailbox.bulkSetConversationRead(
        "usr_reader_one",
        [conversationId],
        true
      )
    ).toBe(1);
    expect(
      (await mailbox.getFolderCounts("usr_reader_one", "inbox"))?.unreadCount
    ).toBe(0);
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_two",
          "inbox",
          25,
          null,
          undefined
        )
      )?.items[0]?.unreadCount
    ).toBe(2);

    await mailbox.bulkSetConversationRead(
      "usr_reader_one",
      [conversationId],
      false
    );
    expect(
      (
        await mailbox.listConversations(
          "usr_reader_one",
          "inbox",
          25,
          null,
          undefined
        )
      )?.items[0]?.unreadCount
    ).toBe(1);
    expect(
      await mailbox.bulkSetConversationRead(
        "usr_reader_one",
        ["conv_missing"],
        true
      )
    ).toBe(0);
  });

  it("shows custom folders only while their conversations are in Inbox", async () => {
    const mailbox = mailboxStub(`mbx_global_unread_${crypto.randomUUID()}`);
    const conversationId = "conv_product_unread";
    await mailbox.seedMailbox(
      [
        {
          id: "product",
          name: "Product",
          sortOrder: 100,
        },
      ],
      [
        incoming({
          id: "msg_product_unread",
          conversationId,
          timelineAt: new Date(),
          bodyText: "Unread product message",
        }),
      ],
      [{ id: conversationId, folderId: "product" }]
    );

    expect(
      (await mailbox.getFolderCounts("usr_product", "inbox"))?.unreadCount
    ).toBe(1);
    expect(
      (await mailbox.getFolderCounts("usr_product", "product"))?.unreadCount
    ).toBe(1);
    expect(
      Object.fromEntries(
        (await mailbox.listFolders("usr_product")).map((folder) => [
          folder.id,
          folder,
        ])
      )
    ).toMatchObject({
      inbox: { totalCount: 1, unreadCount: 1 },
      product: { totalCount: 1, unreadCount: 1 },
      archive: { totalCount: 0, unreadCount: 0 },
    });

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "product",
          {
            mailboxState: "archive",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect(
      (await mailbox.getFolderCounts("usr_product", "inbox"))?.unreadCount
    ).toBe(0);
    expect(await mailbox.getFolderCounts("usr_product", "product")).toEqual({
      totalCount: 0,
      unreadCount: 0,
    });
    expect(
      (await mailbox.getFolderCounts("usr_product", "archive"))?.unreadCount
    ).toBe(1);
    expect(
      Object.fromEntries(
        (await mailbox.listFolders("usr_product")).map((folder) => [
          folder.id,
          folder,
        ])
      )
    ).toMatchObject({
      inbox: { totalCount: 0, unreadCount: 0 },
      product: { totalCount: 0, unreadCount: 0 },
      archive: { totalCount: 1, unreadCount: 1 },
    });

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "archive",
          {
            folderId: "product",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect(
      (await mailbox.getFolderCounts("usr_product", "inbox"))?.unreadCount
    ).toBe(1);
    expect(
      (await mailbox.getFolderCounts("usr_product", "product"))?.unreadCount
    ).toBe(1);
  });

  it("keeps outgoing-only conversations out of Inbox distribution folders", async () => {
    const mailbox = mailboxStub(
      `mbx_outgoing_distribution_${crypto.randomUUID()}`
    );

    const conversationId = "conv_outgoing_distribution";
    await mailbox.seedMailbox(
      [
        {
          id: "product",
          name: "Product",
          sortOrder: 100,
        },
      ],
      [
        {
          id: "msg_outgoing_distribution",
          conversationId,
          direction: "outgoing",
          fromJson: [{ address: "me@example.test", name: null }],
          toJson: [{ address: "customer@example.net", name: null }],
          subject: "Outgoing only",
          timelineAt: new Date(),
          transportState: "submitted",
        },
      ]
    );

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "sent",
          {
            mailboxState: "archive",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "archive",
          {
            mailboxState: "active",
            folderId: null,
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(0);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "archive",
          {
            mailboxState: "active",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "sent",
          {
            folderId: "product",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(0);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          [conversationId],
          "sent",
          {
            folderId: "missing",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBeNull();
    expect(
      await mailbox.bulkSetConversationRead(
        "usr_outgoing_distribution",
        [conversationId],
        false
      )
    ).toBe(0);
    expect(
      (
        await mailbox.listConversations(
          "usr_outgoing_distribution",
          "sent",
          25,
          null,
          undefined
        )
      )?.items
    ).toMatchObject([{ hasIncoming: false }]);
    expect(await mailbox.getConversationSnapshot(conversationId)).toMatchObject(
      {
        mailboxState: "active",
        folderId: null,
        readStates: [],
      }
    );
  });

  it("applies bulk actions once and cleans permanently deleted message objects", async () => {
    const mailboxId = `mbx_bulk_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const now = Date.now();

    const [bodyKey, rawKey, attachmentKey] = [
      `mailboxes/${mailboxId}/bulk/${crypto.randomUUID()}/body.html`,
      `mailboxes/${mailboxId}/bulk/${crypto.randomUUID()}/raw.eml`,
      `mailboxes/${mailboxId}/bulk/${crypto.randomUUID()}/attachment.txt`,
    ];

    const objectKeys = [bodyKey, rawKey, attachmentKey];

    await Promise.all(
      objectKeys.map((key) => env.MAIL_STORAGE.put(key, "stored"))
    );
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_bulk_first",
            conversationId: "conv_bulk_first",
            timelineAt: new Date(now - 1000),
            bodyText: "First bulk message",
          }),
          bodyHtmlR2Key: bodyKey,
          rawMimeR2Key: rawKey,
          attachmentsJson: [
            {
              id: "att_bulk_first",
              r2Key: attachmentKey,
              filename: "attachment.txt",
              contentType: "text/plain",
              size: 6,
              contentId: null,
              disposition: "attachment",
              delivery: "attached",
              downloadTokenHash: null,
              downloadExpiresAt: null,
            },
          ],
        },
        incoming({
          id: "msg_bulk_second",
          conversationId: "conv_bulk_second",
          timelineAt: new Date(now),
          bodyText: "Second bulk message",
        }),
      ]
    );
    const conversationIds = ["conv_bulk_first", "conv_bulk_second"];

    expect(
      await mailbox.bulkSetConversationRead(
        "usr_bulk_one",
        conversationIds,
        true
      )
    ).toBe(2);
    expect(
      (await mailbox.listFolders("usr_bulk_one")).find(
        (folder) => folder.id === "inbox"
      )?.unreadCount
    ).toBe(0);
    expect(
      (await mailbox.listFolders("usr_bulk_two")).find(
        (folder) => folder.id === "inbox"
      )?.unreadCount
    ).toBe(2);

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          conversationIds,
          "inbox",
          {
            mailboxState: "archive",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(2);
    await expect(
      mailbox.permanentlyDeleteConversations(conversationIds)
    ).resolves.toEqual({ deletedIds: [] });
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          conversationIds,
          "inbox",
          {
            mailboxState: "trash",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(0);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          conversationIds,
          "archive",
          {
            mailboxState: "trash",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(2);
    // Even a teammate who hasn't read the mail gets no push once it's in Trash.
    expect(
      await mailbox.pushDestination("msg_bulk_first", "usr_bulk_two")
    ).toBeNull();
    // One deleted meanwhile (by a teammate, or retention) doesn't keep the
    // rest in Trash.
    await expect(
      mailbox.permanentlyDeleteConversations([
        ...conversationIds,
        "conv_deleted_meanwhile",
      ])
    ).resolves.toMatchObject({ deletedIds: { length: 2 } });
    expect(await mailbox.getConversationSnapshot("conv_bulk_first")).toBeNull();
    expect(
      await mailbox.getConversationSnapshot("conv_bulk_second")
    ).toBeNull();
    expect(
      await mailbox.pushDestination("msg_bulk_first", "usr_bulk_one")
    ).toBeNull();

    await runAlarmUntil(mailboxId, async () =>
      (
        await Promise.all(objectKeys.map((key) => env.MAIL_STORAGE.get(key)))
      ).every((object) => object === null)
    );

    expect(
      await Promise.all(objectKeys.map((key) => env.MAIL_STORAGE.get(key)))
    ).toEqual([null, null, null]);
  });

  it("does not recreate permanently deleted email from pending inbound work", async () => {
    const mailboxId = `mbx_pending_delete_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const deliveryId = `pending_delete_${crypto.randomUUID()}`;
    const messageId = inboundMessageId(deliveryId);
    const conversationId = "conv_pending_delete";
    const rawObjectKey = `mailboxes/${mailboxId}/raw/${deliveryId}.eml`;
    const now = Date.now();
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "From: Pending Sender <sender@example.net>",
        "To: me@example.test",
        "Subject: Pending delete",
        "Message-ID: <pending-delete@example.net>",
        "",
        "This message must not return.",
      ].join("\r\n")
    );
    await mailbox.enqueueInbound({
      id: deliveryId,
      mailboxId,
      rawObjectKey,
      envelopeFrom: "sender@example.net",
      envelopeTo: "me@example.test",
      receivedAt: now,
    });
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: messageId,
            conversationId,
            timelineAt: new Date(now),
            bodyText: "Already visible",
          }),
          rawMimeR2Key: rawObjectKey,
        },
      ],
      [{ id: conversationId, mailboxState: "trash" }]
    );

    await expect(
      mailbox.permanentlyDeleteConversations([conversationId])
    ).resolves.toMatchObject({ deletedIds: { length: 1 } });
    expect(await mailbox.getEmail(messageId)).toBeNull();

    await runAlarmUntil(
      mailboxId,
      async () =>
        (await env.MAIL_STORAGE.get(rawObjectKey)) === null &&
        (await hooks.mailboxSql(mailboxId, "select * from pending_inbound"))
          .length === 0
    );
    expect(await mailbox.getEmail(messageId)).toBeNull();
    expect(await env.MAIL_STORAGE.get(rawObjectKey)).toBeNull();
  });

  it("applies every bulk action beyond the SQLite parameter limit", async () => {
    const mailbox = mailboxStub(`mbx_large_bulk_${crypto.randomUUID()}`);
    const now = Date.now();

    const conversationIds = Array.from(
      { length: 101 },
      (_, index) => `conv_large_bulk_${index}`
    );

    await mailbox.seedMailbox(
      [],
      conversationIds.map((conversationId, index) =>
        incoming({
          id: `msg_large_bulk_${index}`,
          conversationId,
          timelineAt: new Date(now + index),
          bodyText: `Large bulk message ${index}`,
        })
      )
    );

    expect(
      await mailbox.bulkSetConversationRead(
        "usr_large_bulk",
        conversationIds,
        true
      )
    ).toBe(conversationIds.length);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          conversationIds,
          "inbox",
          {
            mailboxState: "archive",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(conversationIds.length);
    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          conversationIds,
          "archive",
          {
            mailboxState: "trash",
          },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(conversationIds.length);
    await expect(
      mailbox.permanentlyDeleteConversations(conversationIds)
    ).resolves.toMatchObject({
      deletedIds: { length: conversationIds.length },
    });
  });

  it("keeps shared objects until their last referencing email is deleted", async () => {
    const mailboxId = `mbx_shared_object_${crypto.randomUUID()}`;
    const mailbox = mailboxStub(mailboxId);
    const objectKey = `mailboxes/${mailboxId}/shared/${crypto.randomUUID()}/attachment.txt`;

    const attachment = {
      id: "att_shared",
      r2Key: objectKey,
      filename: "shared.txt",
      contentType: "text/plain",
      size: 6,
      contentId: null,
      disposition: "attachment" as const,
      delivery: "attached" as const,
      downloadTokenHash: null,
      downloadExpiresAt: null,
    };

    await env.MAIL_STORAGE.put(objectKey, "shared");
    await mailbox.seedMailbox(
      [],
      [
        {
          ...incoming({
            id: "msg_shared_object_source",
            conversationId: "conv_shared_object_source",
            timelineAt: new Date(Date.now() - 1000),
            bodyText: "Source",
          }),
          attachmentsJson: [attachment],
        },
        {
          ...incoming({
            id: "msg_shared_object_survivor",
            conversationId: "conv_shared_object_survivor",
            timelineAt: new Date(),
            bodyText: "Survivor",
          }),
          attachmentsJson: [{ ...attachment, id: "att_shared_copy" }],
        },
      ]
    );

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          ["conv_shared_object_source"],
          "inbox",
          { mailboxState: "trash" },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    await expect(
      mailbox.permanentlyDeleteConversations(["conv_shared_object_source"])
    ).resolves.toMatchObject({ deletedIds: { length: 1 } });
    expect(await env.MAIL_STORAGE.get(objectKey)).not.toBeNull();

    expect(
      movedCount(
        await mailbox.bulkUpdateConversations(
          ["conv_shared_object_survivor"],
          "inbox",
          { mailboxState: "trash" },
          { userId: "usr_mover", trustSenders: true }
        )
      )
    ).toBe(1);
    await expect(
      mailbox.permanentlyDeleteConversations(["conv_shared_object_survivor"])
    ).resolves.toMatchObject({ deletedIds: { length: 1 } });
    // The last delete schedules the object's cleanup.
    expect(await mailbox.testAlarm()).not.toBeNull();
    await runAlarmUntil(
      mailboxId,
      async () => (await env.MAIL_STORAGE.get(objectKey)) === null
    );
    expect(await env.MAIL_STORAGE.get(objectKey)).toBeNull();
  });
});
