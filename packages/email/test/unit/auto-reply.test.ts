import { describe, expect, it } from "bun:test";

import {
  messageSkipReason,
  parseHeaderBlock,
} from "@open-workspace/email/worker/mail/auto-reply.ts";

const OWN = ["sam@example.test", "billing@example.test"];

function reason(
  headerLines: string[],
  input: {
    envelopeFrom?: string;
    deliveredTo?: string;
    listAddress?: string;
    mailboxState?: "active" | "archive" | "spam" | "trash";
    attachments?: { filename: string; contentType: string }[];
  } = {}
) {
  const raw = new TextEncoder().encode(
    [
      "From: Anna <anna@example.net>",
      "To: sam@example.test",
      "Subject: Question",
      ...headerLines,
      "",
      "Precedence: bulk",
    ].join("\r\n")
  ).buffer;

  return messageSkipReason({
    headers: parseHeaderBlock(raw),
    envelopeFrom: input.envelopeFrom ?? "anna@example.net",
    deliveredTo: input.deliveredTo ?? "sam@example.test",
    ownAddresses: OWN,
    listAddress: input.listAddress ?? null,
    mailboxState: input.mailboxState ?? "active",
    email: {
      attachmentsJson: (input.attachments ?? []).map((file, index) => ({
        id: `att_${index}`,
        r2Key: `att_${index}`,
        size: 1,
        contentId: null,
        disposition: "attachment",
        delivery: "attached",
        downloadTokenHash: null,
        downloadExpiresAt: null,
        ...file,
      })),
    },
  });
}

describe("messageSkipReason", () => {
  it.each([
    ["Auto-Submitted: auto-replied", "auto-submitted"],
    ["Auto-Submitted: auto-generated", "auto-submitted"],
    [
      "Auto-Submitted: Auto-Notified; owner-email=x@example.net",
      "auto-submitted",
    ],
    ["auto-submitted: AUTO-REPLIED", "auto-submitted"],
    ["Auto-Submitted:\r\n auto-replied", "auto-submitted"],
    ["Precedence: bulk", "precedence"],
    ["Precedence: list", "precedence"],
    ["Precedence: junk", "precedence"],
    ["Precedence: auto_reply", "precedence"],
    ["Precedence:  BULK ", "precedence"],
    ["List-Id: Team <team.example.net>", "mailing list"],
    ["List-Unsubscribe: <mailto:leave@example.net>", "mailing list"],
    ["X-Auto-Response-Suppress: OOF", "x-auto-response-suppress"],
    ["X-Auto-Response-Suppress: All", "x-auto-response-suppress"],
    [
      "X-Auto-Response-Suppress: DR, RN, NRN, OOF, AutoReply",
      "x-auto-response-suppress",
    ],
    ["X-Auto-Response-Suppress: dr, oof", "x-auto-response-suppress"],
    [
      "Content-Type: multipart/report; report-type=delivery-status",
      "delivery report",
    ],
    [
      'Content-Type: Multipart/Report; report-type="disposition-notification"',
      "delivery report",
    ],
    ["Content-Type: text/calendar; method=REQUEST", "calendar message"],
  ])("%j → %s", (header, expected) => {
    expect(reason([header])).toBe(expected);
  });

  it.each([
    ["Auto-Submitted: no"],
    ["Auto-Submitted: No"],
    ["Precedence: first-class"],
    ["Precedence: normal"],
    ["X-Auto-Response-Suppress: DR, RN, NRN"],
    ["X-Auto-Response-Suppress: AutoReply"],
    ["Content-Type: multipart/mixed; boundary=x"],
    ["X-List-Note: not a list"],
  ])("answers mail with %j", (header) => {
    expect(reason([header])).toBeNull();
  });

  it("reads only the header block, not a header-like body line", () => {
    expect(reason([])).toBeNull();
  });

  it.each([
    [{ filename: "invite.ics", contentType: "application/octet-stream" }],
    [{ filename: "invite", contentType: "text/calendar; method=REQUEST" }],
    [{ filename: "INVITE.ICS", contentType: "application/octet-stream" }],
    [{ filename: "meeting", contentType: "application/ics" }],
  ])("skips a calendar part %j", (attachment) => {
    expect(reason([], { attachments: [attachment] })).toBe("calendar message");
  });

  it("answers mail with an ordinary attachment", () => {
    expect(
      reason([], {
        attachments: [
          { filename: "notes.pdf", contentType: "application/pdf" },
        ],
      })
    ).toBeNull();
  });

  it.each([
    ["MAILER-DAEMON@mx.example.net", "system sender"],
    ["postmaster@example.net", "system sender"],
    ["noreply@example.net", "system sender"],
    ["no-reply@example.net", "system sender"],
    ["NoReply@example.net", "system sender"],
    ["donotreply@example.net", "system sender"],
    ["do-not-reply@example.net", "system sender"],
    ["bounce@example.net", "system sender"],
    ["bounces+abc=example.test@lists.example.net", "system sender"],
    ["bounces-123@example.net", "system sender"],
    ["<noreply@example.net>", "system sender"],
    ["", "empty envelope sender"],
    ["<>", "empty envelope sender"],
    ["  ", "empty envelope sender"],
    ["sam@example.test", "own address"],
    ["Billing@Example.Test", "own address"],
    ["<sam@example.test>", "own address"],
    ["anna@example.net", null],
    ["noreplyteam@example.net", null],
    ["bouncer@example.net", null],
    ["postmaster.anna@example.net", null],
  ])("envelope sender %j → %s", (envelopeFrom, expected) => {
    expect(reason([], { envelopeFrom })).toBe(expected);
  });

  it.each([
    ["sam@example.test", null],
    ["SAM@Example.Test", null],
    ["billing@example.test", null],
    ["sam+shop@example.test", null],
    ["sam+a+b@example.test", null],
    ["anything@example.test", "catch-all delivery"],
    ["+sam@example.test", "catch-all delivery"],
  ])("delivered to %j → %s", (deliveredTo, expected) => {
    expect(reason([], { deliveredTo })).toBe(expected);
  });

  it("never answers Spam, Trash or a workspace list's copy, first of all", () => {
    expect(reason([], { mailboxState: "spam" })).toBe("spam");
    expect(reason([], { mailboxState: "trash" })).toBe("trash");
    expect(reason([], { mailboxState: "archive" })).toBeNull();
    expect(reason([], { listAddress: "team@example.test" })).toBe(
      "mailing list copy"
    );
    expect(
      reason(["Auto-Submitted: auto-replied"], { mailboxState: "spam" })
    ).toBe("spam");
  });
});
