import { beforeAll, describe, expect, it } from "bun:test";

import { createDb } from "@open-workspace/core/module";
import { teamMembers, teams, users } from "@open-workspace/core/schema";
import { required } from "@open-workspace/core/shared";
import { eq } from "drizzle-orm";

import { mailboxes } from "../../worker/db/schema";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { runAlarmUntil } from "./mailbox-helpers.ts";
import { env, hooks, mailbox, useFreshWorkspace } from "./workspace.ts";

useFreshWorkspace();

let adminId = "";
let mailboxId = "";

const invitation = [
  "BEGIN:VCALENDAR",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:standup@example.test",
  "SUMMARY:Standup",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

/** What a test sends: `sendMail`'s input, attachments as text. */
type TestMail = {
  mailboxId: string;
  userId: string;
  idempotencyKey: string;
  to: string[];
  subject: string;
  text: string;
  attachments: { filename: string; contentType: string; text: string }[];
};

const sendMail = (mail: TestMail) =>
  hooks.call<{ messageId: string } | { refused: string }>(
    "mailFlow.moduleSendMail",
    mail
  );

beforeAll(async () => {
  mailboxId = await firstMailboxId(await bootstrapAdmin());

  const [admin] = await createDb(env.DB)
    .select({ id: users.id })
    .from(users)
    .where(eq(users.role, "admin"))
    .limit(1);

  adminId = required(admin, "bootstrap created an administrator").id;
});

describe("a module sending mail", () => {
  const invite = {
    idempotencyKey: "evt_invite",
    to: ["guest@example.net"],
    subject: "Invitation: Standup",
    text: "You're invited.",
    attachments: [
      {
        filename: "invite.ics",
        contentType: "text/calendar; method=REQUEST",
        text: invitation,
      },
    ],
  };

  it("sends once per key, stored in the mailbox like any sent message", async () => {
    const first = await sendMail({ ...invite, mailboxId, userId: adminId });
    const again = await sendMail({ ...invite, mailboxId, userId: adminId });

    expect(again).toEqual(first);

    const messageId = "messageId" in first ? first.messageId : "";

    const sent = required(
      await mailbox(mailboxId).getEmail(messageId),
      "the message is stored"
    );

    expect({
      direction: sent.direction,
      to: sent.toJson.map((recipient) => recipient.address),
      subject: sent.subject,
      attachments: sent.attachmentsJson.map((file) => [
        file.filename,
        file.contentType,
      ]),
    }).toEqual({
      direction: "outgoing",
      to: ["guest@example.net"],
      subject: "Invitation: Standup",
      attachments: [["invite.ics", "text/calendar; method=REQUEST"]],
    });
  });

  it("is refused for someone who can't send from the mailbox", async () => {
    const db = createDb(env.DB);
    const now = new Date();
    const teamMailboxId = "mbx_module_readers";

    await db.batch([
      db.insert(users).values([
        {
          id: "usr_module_reader",
          name: "Reader",
          email: "module-reader@example.test",
          role: "member",
          status: "active",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "usr_module_gone",
          name: "Gone",
          email: "module-gone@example.test",
          role: "member",
          status: "disabled",
          createdAt: now,
          updatedAt: now,
        },
      ]),
      db.insert(teams).values({
        id: "team_module_readers",
        name: "Readers",
        slug: "module-readers",
        createdByUserId: adminId,
        createdAt: now,
        updatedAt: now,
      }),
      db.insert(teamMembers).values([
        {
          teamId: "team_module_readers",
          userId: "usr_module_reader",
          permissions: [],
          createdAt: now,
        },
        {
          teamId: "team_module_readers",
          userId: "usr_module_gone",
          permissions: ["send_mail"],
          createdAt: now,
        },
      ]),
      db.insert(mailboxes).values({
        id: teamMailboxId,
        localPart: "readers",
        domain: "example.test",
        displayName: "Readers",
        ownerUserId: null,
        teamId: "team_module_readers",
        createdByUserId: adminId,
        createdAt: now,
        updatedAt: now,
      }),
    ] as const);

    const refusals = await Promise.all(
      [
        { mailboxId: teamMailboxId, userId: "usr_module_reader" },
        { mailboxId: teamMailboxId, userId: "usr_module_gone" },
        { mailboxId, userId: "usr_module_reader" },
        { mailboxId, userId: adminId, to: [] },
      ].map((sender, index) =>
        sendMail({
          ...invite,
          idempotencyKey: `evt_refused_${index}`,
          ...sender,
        })
      )
    );

    expect(refusals).toEqual([
      { refused: "FORBIDDEN" },
      { refused: "FORBIDDEN" },
      { refused: "FORBIDDEN" },
      { refused: "INVALID" },
    ]);
  });
});

describe("a module reading received mail", () => {
  it("gets the message as it arrived, with its invitation part", async () => {
    const raw = [
      "From: <guest@example.net>",
      "To: <admin@example.test>",
      "Subject: Accepted: Standup",
      "Message-ID: <reply@example.net>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/alternative; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "Accepted",
      "--b",
      "Content-Type: text/calendar; method=REPLY",
      "",
      invitation.replace("METHOD:REQUEST", "METHOD:REPLY"),
      "--b--",
      "",
    ].join("\r\n");

    await env.MAIL_STORAGE.put("test/module-reply.eml", raw);
    await mailbox(mailboxId).enqueueInbound({
      id: "in_module_reply",
      mailboxId,
      rawObjectKey: "test/module-reply.eml",
      envelopeFrom: "guest@example.net",
      envelopeTo: "admin@example.test",
      receivedAt: Date.now(),
    });

    const stored = await runAlarmUntil(mailboxId, () =>
      mailbox(mailboxId).getEmailByMessageId("<reply@example.net>")
    );

    const original = await hooks.call<string | null>(
      "mailFlow.moduleReadReceived",
      mailboxId,
      required(stored, "the reply is stored").id
    );

    expect(original).toBe(raw);
  });
});
