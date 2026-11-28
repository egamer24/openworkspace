import { describe, expect, it } from "bun:test";

import { buildReplyPlan } from "@open-workspace/email/worker/mail/reply-plan.ts";

const OWN = ["sam@example.test", "Billing@Example.test"];

const people = (...addresses: string[]) =>
  addresses.map((address) => ({ address, name: null }));

function plan(input: {
  direction?: "incoming" | "outgoing";
  from: string[];
  replyTo?: string[];
  to?: string[];
  envelopeTo?: string;
  cc?: string[];
  bcc?: string[];
  listId?: string;
  listPost?: string;
  submitted?: boolean;
}) {
  return buildReplyPlan(OWN, {
    direction: input.direction ?? "incoming",
    envelopeTo: input.envelopeTo ?? null,
    messageIdHeader: "<m@example.net>",
    transportState: input.submitted === false ? "unconfirmed" : "submitted",
    fromJson: people(...input.from),
    replyToJson: people(...(input.replyTo ?? [])),
    toJson: people(...(input.to ?? [])),
    ccJson: people(...(input.cc ?? [])),
    bccJson: people(...(input.bcc ?? [])),
    listId: input.listId ?? null,
    listPostAddress: input.listPost ?? null,
  });
}

describe("buildReplyPlan", () => {
  it("answers one person only", () => {
    expect(
      plan({ from: ["anna@example.net"], to: ["sam@example.test"] })
    ).toEqual({
      defaultMode: "reply",
      isGroup: false,
      participants: ["anna@example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
      ],
    });
  });

  it("answers everyone visible but the mailbox, its aliases and plus addresses", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        to: ["sam@example.test", "boris@example.net", "SAM@EXAMPLE.TEST"],
        cc: [
          "carol@Example.NET",
          "billing@example.test",
          "sam+shop@example.test",
          "boris@EXAMPLE.net",
          "anna@example.net",
        ],
      })
    ).toEqual({
      defaultMode: "reply_all",
      isGroup: true,
      participants: [
        "anna@example.net",
        "boris@example.net",
        "carol@example.net",
      ],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
        {
          mode: "reply_all",
          label: "Reply all",
          to: ["anna@example.net"],
          cc: ["boris@example.net", "carol@example.net"],
        },
      ],
    });
  });

  it("answers Reply-To instead of From", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        replyTo: ["help@example.net"],
        to: ["sam@example.test"],
        cc: ["boris@example.net"],
      })
    ).toEqual({
      defaultMode: "reply_all",
      isGroup: true,
      participants: ["anna@example.net", "boris@example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["help@example.net"], cc: [] },
        {
          mode: "reply_all",
          label: "Reply all",
          to: ["help@example.net"],
          cc: ["boris@example.net"],
        },
      ],
    });
  });

  it("is no group when the only other address is the sender twice", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        to: ["sam@example.test"],
        cc: ["anna@EXAMPLE.net"],
      })
    ).toEqual({
      defaultMode: "reply",
      isGroup: false,
      participants: ["anna@example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
      ],
    });
  });

  it("answers mail the mailbox got as a Bcc privately by default", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        to: ["team@elsewhere.example"],
        envelopeTo: "catch-all@example.test",
        cc: ["boris@example.net"],
      })
    ).toEqual({
      defaultMode: "reply",
      isGroup: false,
      participants: ["anna@example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
        {
          mode: "reply_all",
          label: "Reply all",
          to: ["anna@example.net"],
          cc: ["team@elsewhere.example", "boris@example.net"],
        },
      ],
    });
  });

  it("answers a mailing list post to the list, and privately to its author, never to Reply-To", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        replyTo: ["team@lists.example.net"],
        to: ["team@lists.example.net"],
        listId: "team.lists.example.net",
        listPost: "team@lists.example.net",
        envelopeTo: "team@lists.example.net",
      })
    ).toEqual({
      defaultMode: "reply_list",
      isGroup: true,
      participants: ["anna@example.net", "team@lists.example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
        {
          mode: "reply_list",
          label: "Reply to list",
          to: ["team@lists.example.net"],
          cc: [],
        },
      ],
    });
  });

  it("answers a list without List-Post privately", () => {
    expect(
      plan({
        from: ["anna@example.net"],
        to: ["sam@example.test"],
        listId: "news.example.net",
      })
    ).toEqual({
      defaultMode: "reply",
      isGroup: true,
      participants: ["anna@example.net"],
      actions: [
        { mode: "reply", label: "Reply", to: ["anna@example.net"], cc: [] },
      ],
    });
  });

  it("continues sent mail to its recipients, each once", () => {
    expect(
      plan({
        direction: "outgoing",
        bcc: ["hidden@example.net"],
        from: ["sam@example.test"],
        to: ["anna@example.net", "sam@example.test"],
        cc: ["anna@EXAMPLE.NET", "boris@example.net", "billing@example.test"],
      })
    ).toEqual({
      defaultMode: "continue",
      isGroup: true,
      participants: ["anna@example.net", "boris@example.net"],
      actions: [
        {
          mode: "continue",
          label: "Continue",
          to: ["anna@example.net"],
          cc: ["boris@example.net"],
        },
      ],
    });
  });

  it("continues a note to the mailbox at the address originally used", () => {
    expect(
      plan({
        direction: "outgoing",
        from: ["sam@example.test"],
        to: ["billing+notes@example.test"],
      }).actions
    ).toMatchObject([
      { mode: "continue", to: ["billing+notes@example.test"], cc: [] },
    ]);
  });

  it("offers nothing for sent mail that never went out", () => {
    expect(
      plan({
        direction: "outgoing",
        from: ["sam@example.test"],
        to: ["anna@example.net"],
        submitted: false,
      })
    ).toEqual({
      defaultMode: "continue",
      isGroup: false,
      participants: ["anna@example.net"],
      actions: [],
    });
  });
});
