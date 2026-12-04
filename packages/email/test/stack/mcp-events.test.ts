import { beforeAll, describe, expect, it } from "bun:test";

import { coreQueueRoles, required } from "@open-workspace/core/shared";
import { mcpAccessToken } from "@open-workspace/core/testing";
import { z } from "zod";

import {
  EMAIL_RECEIVED_EVENT,
  EMAIL_WEBHOOK_SOURCE,
} from "../../shared/webhooks.ts";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const PROTOCOL = "2026-07-28";
const OTHERS_MAILBOX = "mbx_events_other";

let token = "";
let ownMailbox = "";

const answer = z.object({
  result: z
    .object({
      events: z.array(z.looseObject({ eventId: z.string() })),
      cursor: z.string(),
    })
    .optional(),
  error: z.object({ code: z.number() }).optional(),
});

/** What a poll asks for: from where, and what the subscription narrows it by. */
type PollParams = {
  cursor: string | null;
  arguments?: { includeSpam?: boolean; from?: string; mailboxes?: string[] };
};

async function poll(params: PollParams) {
  const response = await worker.fetch(
    new Request("http://example.test/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "mcp-method": "events/poll",
        "mcp-name": EMAIL_RECEIVED_EVENT,
        "mcp-protocol-version": PROTOCOL,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "events/poll",
        params: {
          name: EMAIL_RECEIVED_EVENT,
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL,
            "io.modelcontextprotocol/clientInfo": {
              name: "events-test",
              version: "1.0.0",
            },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    })
  );

  return answer.parse(await response.json());
}

/** Stores a received message in a mailbox and dispatches its event, as delivery does. */
async function receive(input: {
  mailboxId: string;
  id: string;
  from: string;
  spam?: boolean;
}) {
  await mailbox(input.mailboxId).seedMailbox(
    [],
    [
      {
        id: input.id,
        conversationId: `conv_${input.id}`,
        direction: "incoming",
        fromJson: [{ address: input.from, name: "Sender" }],
        toJson: [{ address: "events@example.test", name: null }],
        subject: `About ${input.id}`,
        bodyText: "Not in the event",
        timelineAt: new Date("2026-12-01T10:00:00.000Z"),
        transportState: "received",
      },
    ],
    [
      {
        id: `conv_${input.id}`,
        mailboxState: input.spam ? "spam" : "active",
      },
    ]
  );

  const event = {
    eventId: `evt_${input.id}`,
    eventType: EMAIL_RECEIVED_EVENT,
    occurredAt: Date.now(),
    source: {
      kind: EMAIL_WEBHOOK_SOURCE,
      resourceId: input.mailboxId,
      messageId: input.id,
    },
  };

  const dispatched = await hooks.queue(coreQueueRoles.webhooks, [
    { body: { type: "dispatch", ...event } },
  ]);

  expect(dispatched.outcomes).toEqual([{ ack: true, retry: false }]);

  // The dispatch queued it for the journal; journaled here, so the test
  // needn't wait for the queue (journaling it twice keeps one row).
  const journaled = await hooks.queue(coreQueueRoles.mcpEvents, [
    { body: { type: "event-journal", ...event } },
  ]);

  expect(journaled.outcomes).toEqual([{ ack: true, retry: false }]);
}

beforeAll(async () => {
  const cookie = await bootstrapAdmin("events@example.test", "Events Admin");
  ownMailbox = await firstMailboxId(cookie);
  token = (await mcpAccessToken(cookie, { scope: "mail.read" })).accessToken;

  // A mailbox on no one's desk: not even an administrator reads its mail.
  await env.DB.prepare(
    "INSERT INTO mailboxes (id, local_part, domain, display_name, created_by_user_id) SELECT ?, 'unread', 'example.test', 'Unread', id FROM users LIMIT 1"
  )
    .bind(OTHERS_MAILBOX)
    .run();
});

describe("email.received for MCP clients", () => {
  it("carries who and what, for mailboxes the person can open, without spam unless asked", async () => {
    const start = required((await poll({ cursor: null })).result, "a poll");

    await receive({
      mailboxId: ownMailbox,
      id: "msg_events_ada",
      from: "ada@lovelace.test",
    });
    await receive({
      mailboxId: ownMailbox,
      id: "msg_events_spam",
      from: "offers@spam.test",
      spam: true,
    });
    await receive({
      mailboxId: OTHERS_MAILBOX,
      id: "msg_events_hidden",
      from: "ada@lovelace.test",
    });

    const inbox = required(
      (await poll({ cursor: start.cursor })).result,
      "a poll"
    );

    expect(inbox.events).toEqual([
      {
        eventId: "evt_msg_events_ada",
        name: EMAIL_RECEIVED_EVENT,
        timestamp: expect.any(String),
        data: {
          mailboxId: ownMailbox,
          mailboxAddress: "events@example.test",
          messageId: "msg_events_ada",
          conversationId: "conv_msg_events_ada",
          subject: "About msg_events_ada",
          from: { name: "Sender", address: "ada@lovelace.test" },
          receivedAt: "2026-12-01T10:00:00.000Z",
          spam: false,
        },
      },
    ]);

    const withSpam = required(
      (await poll({ cursor: start.cursor, arguments: { includeSpam: true } }))
        .result,
      "a poll"
    );

    expect(withSpam.events.map((event) => event.eventId)).toEqual([
      "evt_msg_events_ada",
      "evt_msg_events_spam",
    ]);

    const fromDomain = required(
      (
        await poll({
          cursor: start.cursor,
          arguments: { from: "spam.test", includeSpam: true },
        })
      ).result,
      "a poll"
    );

    expect(fromDomain.events.map((event) => event.eventId)).toEqual([
      "evt_msg_events_spam",
    ]);

    // A domain written with its @ is the same filter.
    const fromAtDomain = required(
      (
        await poll({
          cursor: start.cursor,
          arguments: { from: "@spam.test", includeSpam: true },
        })
      ).result,
      "a poll"
    );

    expect(fromAtDomain.events.map((event) => event.eventId)).toEqual([
      "evt_msg_events_spam",
    ]);

    // Asking for a mailbox the person can't open is refused outright.
    expect(
      (
        await poll({
          cursor: start.cursor,
          arguments: { mailboxes: [OTHERS_MAILBOX] },
        })
      ).error?.code
    ).toBe(-32_024);
  });

  it("moves past an event an older release journaled in another shape", async () => {
    const start = required((await poll({ cursor: null })).result, "a poll");

    await env.DB.prepare(
      "INSERT INTO event_journal (event_id, event_type, resource_id, data, occurred_at) VALUES ('evt_events_old_shape', ?, ?, '{\"before\":true}', ?)"
    )
      .bind(EMAIL_RECEIVED_EVENT, ownMailbox, Date.now())
      .run();

    await receive({
      mailboxId: ownMailbox,
      id: "msg_events_after",
      from: "ada@lovelace.test",
    });

    const after = required(
      (
        await poll({
          cursor: start.cursor,
          arguments: { from: "lovelace.test" },
        })
      ).result,
      "a poll"
    );

    expect(after.events.map((event) => event.eventId)).toEqual([
      "evt_msg_events_after",
    ]);
  });
});
