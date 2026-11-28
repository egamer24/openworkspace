import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { DEMO_UNSUBSCRIBE_HOST } from "@open-workspace/email/worker/mail/demo-routes.ts";
import { inboundMessageId } from "@open-workspace/email/worker/mail/inbound.ts";
import type { WorkspaceFeedbackSummary } from "@open-workspace/email/worker/mail/workspace-safety.ts";
import type { NewEmail } from "@open-workspace/email/worker/mailbox/schema.ts";
import { z } from "zod";

import { jsonValue, readJson } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { drainInbound } from "./mail-flow-helpers.ts";
import { pollUntil } from "./poll.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/** The workspace's spam feedback about a sender, as another mailbox's classifier reads it (in the Worker). */
const workspaceFeedbackSummary = (mailboxId: string, address: string) =>
  hooks.call<WorkspaceFeedbackSummary>(
    "mailFlow.workspaceFeedbackSummary",
    mailboxId,
    address
  );

/** A JSON object body, for bodies a test matches whole or reads one field of. */
const jsonObject = z.record(z.string(), jsonValue);

/** The parts of a conversation view these tests read; the rest passes through for `toMatchObject`. */
const conversationView = z.looseObject({
  mailboxState: z.string(),
  folderId: z.string().nullable(),
  messages: z.array(
    z.looseObject({
      id: z.string(),
      isRead: z.boolean(),
      reported: z.boolean(),
      unsubscription: z
        .looseObject({ status: z.string(), method: z.string() })
        .nullable(),
      sender: z
        .looseObject({
          block: z
            .looseObject({ pattern: z.string(), workspace: z.boolean() })
            .nullable(),
          trustedAt: z.number().nullable(),
        })
        .nullable(),
      screening: z.looseObject({ blocked: z.string().nullable() }).nullable(),
      security: z
        .looseObject({
          warnings: z.array(z.looseObject({ kind: z.string() })),
          replyToMismatch: jsonValue,
        })
        .nullable(),
    })
  ),
});

const mailboxesBody = z.looseObject({
  mailboxes: z.array(z.looseObject({ id: z.string() })),
});

const bootstrapBody = z.looseObject({
  user: z.looseObject({ id: z.string() }),
});

const blockedSendersBody = z.looseObject({
  blocked: z.array(z.looseObject({ pattern: z.string() })),
});

let cookie = "";
let mailboxId = "";
let userId = "";

function request(
  path: string,
  init: { method?: string; json?: JsonValue } = {}
) {
  const headers = new Headers({ cookie });

  if (init.json !== undefined) headers.set("content-type", "application/json");

  return worker.fetch(
    new Request(`http://example.test${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );
}

async function api(
  path: string,
  init: { method?: string; json?: JsonValue } = {}
) {
  const response = await request(path, init);

  return {
    status: response.status,
    body: await readJson(response, jsonObject),
  };
}

function incoming(id: string, overrides: Partial<NewEmail> = {}) {
  return {
    id,
    conversationId: `conv_${id}`,
    direction: "incoming",
    fromJson: [{ address: "news@list.example", name: "List" }],
    toJson: [{ address: "admin@example.test", name: null }],
    subject: `Subject ${id}`,
    timelineAt: new Date(),
    transportState: "received",
    ...overrides,
  } satisfies NewEmail;
}

async function deliver(raw: string, envelopeFrom: string) {
  const box = mailbox(mailboxId);
  const id = `delivery_${crypto.randomUUID()}`;
  const rawObjectKey = `test/${id}/raw.eml`;
  await env.MAIL_STORAGE.put(rawObjectKey, raw);
  await box.enqueueInbound({
    id,
    mailboxId,
    rawObjectKey,
    envelopeFrom,
    envelopeTo: "admin@example.test",
    receivedAt: Date.now(),
  });
  await drainInbound(mailboxId);
  const email = await box.getEmail(inboundMessageId(id));
  expect(email).toBeTruthy();

  return required(email, "the delivered message is stored");
}

async function conversationState(conversationId: string) {
  const response = await request(
    `/api/mail/conversations/${conversationId}?mailboxId=${mailboxId}`
  );

  return readJson(response, conversationView);
}

/** The first message of a conversation view. */
function firstMessage(view: z.output<typeof conversationView>) {
  return required(view.messages[0], "the conversation has a message");
}

function rawMessage(from: string, subject: string, extra: string[] = []) {
  return [
    `From: ${from}`,
    "To: admin@example.test",
    `Subject: ${subject}`,
    `Message-ID: <${crypto.randomUUID()}@sender.example>`,
    ...extra,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Hello",
    "",
  ].join("\r\n");
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request("http://example.test/api/auth/mock/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "bootstrap sets a session cookie"
  );

  const { mailboxes } = await readJson(
    await request("/api/mail/mailboxes"),
    mailboxesBody
  );

  mailboxId = required(mailboxes[0], "the admin has a mailbox").id;

  const state = await readJson(await request("/api/bootstrap"), bootstrapBody);
  userId = state.user.id;
});

describe("sender blocks at ingestion", () => {
  it("sends blocked senders to Spam before AI", async () => {
    expect(
      (
        await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
          method: "POST",
          json: { pattern: "spam.example" },
        })
      ).body
    ).toMatchObject({
      ok: true,
      block: { pattern: "@spam.example", scope: "domain" },
    });
    expect(
      (
        await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
          method: "POST",
          json: { pattern: "admin@example.test" },
        })
      ).status
    ).toBe(400);

    // Another of the workspace's domains: colleagues' mail would go to Spam.
    const otherDomain = await Promise.all(
      ["secondary.test", "@secondary.test"].map(
        async (pattern) =>
          (
            await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
              method: "POST",
              json: { pattern },
            })
          ).status
      )
    );

    expect(otherDomain).toEqual([400, 400]);

    // One colleague is this mailbox's choice.
    expect(
      (
        await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
          method: "POST",
          json: { pattern: "noisy@secondary.test" },
        })
      ).status
    ).toBe(200);

    const blocked = await deliver(
      rawMessage("Deals <deals@mail.spam.example>", "Deal"),
      "bounce@spam.example"
    );

    const blockedView = await conversationState(blocked.conversationId);
    expect(blockedView.mailboxState).toBe("spam");
    expect(blockedView.messages[0]).toMatchObject({
      screening: { blocked: "mailbox" },
      sender: { block: { pattern: "@spam.example", workspace: false } },
    });

    const other = await deliver(
      rawMessage("Digest <hello@digest.example>", "Your weekly digest"),
      "b@digest.example"
    );

    const otherView = await conversationState(other.conversationId);
    expect(otherView.mailboxState).toBe("active");
    expect(firstMessage(otherView).screening).toBeNull();
  });

  it("applies workspace-wide blocks from administrators in every mailbox", async () => {
    await mailbox(mailboxId).insertEmail(
      incoming("msg_evil_old", {
        fromJson: [{ address: "cfo@mail.evil.example", name: "CFO" }],
      })
    );
    expect(
      (
        await api("/api/admin/blocked-senders", {
          method: "POST",
          json: { pattern: "@evil.example" },
        })
      ).body
    ).toMatchObject({
      ok: true,
      pattern: "@evil.example",
      moved: { conversations: 1, mailboxes: 1, failedMailboxes: 0 },
    });
    expect((await conversationState("conv_msg_evil_old")).mailboxState).toBe(
      "spam"
    );
    expect(
      (
        await api("/api/admin/blocked-senders", {
          method: "POST",
          json: { pattern: "example.test" },
        })
      ).status
    ).toBe(400);

    const email = await deliver(
      rawMessage("CEO <ceo@evil.example>", "Urgent"),
      "ceo@evil.example"
    );

    const view = await conversationState(email.conversationId);
    expect(view.mailboxState).toBe("spam");
    expect(firstMessage(view).screening).toMatchObject({
      blocked: "workspace",
    });

    const listed = await api("/api/admin/blocked-senders");
    expect(listed.body.blockedSenders).toEqual([
      {
        pattern: "@evil.example",
        scope: "domain",
        createdByName: expect.any(String),
        createdAt: expect.any(String),
      },
    ]);
    expect(
      (
        await api("/api/admin/blocked-senders?pattern=%40evil.example", {
          method: "DELETE",
        })
      ).body.ok
    ).toBe(true);
    expect(
      (await api("/api/admin/blocked-senders")).body.blockedSenders
    ).toEqual([]);
    expect(
      (
        await api("/api/admin/blocked-senders?pattern=%40evil.example", {
          method: "DELETE",
        })
      ).status
    ).toBe(404);
  });

  it("retries a delivery whose workspace blocks can't be read, never delivering it unscreened", async () => {
    await api("/api/admin/blocked-senders", {
      method: "POST",
      json: { pattern: "@harass.example" },
    });

    const box = mailbox(mailboxId);
    const id = `delivery_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${id}/raw.eml`;
    await env.MAIL_STORAGE.put(
      rawObjectKey,
      rawMessage("Harasser <x@harass.example>", "Again")
    );

    // The workspace's blocks can't be read while the delivery is processed.
    await env.DB.prepare(
      "ALTER TABLE blocked_senders RENAME TO blocked_senders_away"
    ).run();

    try {
      await box.enqueueInbound({
        id,
        mailboxId,
        rawObjectKey,
        envelopeFrom: "x@harass.example",
        envelopeTo: "admin@example.test",
        receivedAt: Date.now(),
      });
      await pollUntil(
        async () => {
          await hooks.runAlarm(mailboxId);

          const [row] = await hooks.mailboxRows(
            mailboxId,
            z.object({ attempts: z.number() }),
            "SELECT attempts FROM pending_inbound WHERE id = ?",
            id
          );

          return !row || row.attempts > 0;
        },
        { failure: "The delivery was not attempted" }
      );
      expect(await box.getEmail(inboundMessageId(id))).toBeNull();
    } finally {
      await env.DB.prepare(
        "ALTER TABLE blocked_senders_away RENAME TO blocked_senders"
      ).run();
    }

    // Retried once they can be: blocked, into Spam.
    await hooks.mailboxSql(
      mailboxId,
      "UPDATE pending_inbound SET next_attempt_at = 0 WHERE id = ?",
      id
    );
    await drainInbound(mailboxId);

    const email = required(
      await box.getEmail(inboundMessageId(id)),
      "the retried delivery is stored"
    );

    const view = await conversationState(email.conversationId);
    expect(view.mailboxState).toBe("spam");
    expect(firstMessage(view).screening).toMatchObject({
      blocked: "workspace",
    });
    await api("/api/admin/blocked-senders?pattern=%40harass.example", {
      method: "DELETE",
    });
  });

  it("moves existing mail when asked, unblocks, and trusts senders", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_existing_1", {
        fromJson: [{ address: "pest@pests.example", name: null }],
      })
    );
    await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
      method: "POST",
      json: { pattern: "pest@pests.example", moveExisting: true },
    });
    expect((await conversationState("conv_msg_existing_1")).mailboxState).toBe(
      "spam"
    );

    const list = await readJson(
      await request(`/api/mail/mailboxes/${mailboxId}/blocked-senders`),
      blockedSendersBody
    );

    expect(list.blocked.map((item) => item.pattern)).toContain(
      "pest@pests.example"
    );
    expect(
      (
        await api(
          `/api/mail/mailboxes/${mailboxId}/blocked-senders?pattern=pest%40pests.example`,
          { method: "DELETE" }
        )
      ).body.ok
    ).toBe(true);

    expect(
      (
        await api(
          `/api/mail/messages/msg_existing_1/not-spam?mailboxId=${mailboxId}`,
          { method: "POST" }
        )
      ).body
    ).toMatchObject({ ok: true, places: [{ left: true }] });
    const view = await conversationState("conv_msg_existing_1");
    expect(view.mailboxState).toBe("active");
    expect(firstMessage(view).sender?.trustedAt).toEqual(expect.any(Number));
  });

  it("holds mail back by its envelope sender as delivery does: moved, shown blocked, never trusted", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_bounced_via", {
        fromJson: [{ address: "x@ok.example", name: null }],
        envelopeFrom: "bounce@bad.example",
      })
    );
    await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
      method: "POST",
      json: { pattern: "@bad.example", moveExisting: true },
    });

    // The block moves it, and the reader shows it blocked.
    const view = await conversationState("conv_msg_bounced_via");
    expect(view.mailboxState).toBe("spam");
    expect(firstMessage(view).sender?.block).toMatchObject({
      pattern: "@bad.example",
      workspace: false,
    });

    // Not spam takes it out, but says nothing about its From address:
    // the block still holds that mail back.
    expect(
      (
        await api(
          `/api/mail/messages/msg_bounced_via/not-spam?mailboxId=${mailboxId}`,
          { method: "POST" }
        )
      ).body
    ).toMatchObject({ ok: true, places: [{ left: true }] });
    expect((await conversationState("conv_msg_bounced_via")).mailboxState).toBe(
      "active"
    );
    expect(
      (await box.getMessageSafetyContext(["x@ok.example"], [])).senders[
        "x@ok.example"
      ]?.trustedAt ?? null
    ).toBeNull();
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "x@ok.example")
    ).toMatchObject({ notSpam: 0 });
  });
});

describe("unsubscribe", () => {
  it("performs one-click against the demo endpoint and records it per list", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_news_1", {
        listId: "weekly.list.example",
        listUnsubscribeJson: {
          httpsUrl: `https://${DEMO_UNSUBSCRIBE_HOST}/one-click/abc`,
          mailto: null,
          oneClick: true,
          reason: null,
        },
      })
    );
    await box.insertEmail(
      incoming("msg_news_2", {
        conversationId: "conv_msg_news_1",
        listId: "<Weekly.List.example>",
      })
    );

    const result = await api(
      `/api/mail/messages/msg_news_1/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: {} }
    );

    expect(result.body).toMatchObject({
      ok: true,
      outcome: "done",
      unsubscription: {
        method: "one_click",
        status: "done",
        target: DEMO_UNSUBSCRIBE_HOST,
      },
    });
    const view = await conversationState("conv_msg_news_1");
    expect(
      view.messages.map((message) => message.unsubscription?.status)
    ).toEqual(["done", "done"]);
  });

  it("falls back to an unsubscribe email, or to the page for the person to open", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_mailto", {
        fromJson: [{ address: "promo@shop.example", name: "Shop" }],
        listUnsubscribeJson: {
          httpsUrl: "https://shop.example/u/1",
          mailto: "mailto:leave@shop.example?subject=stop",
          oneClick: false,
          reason: "no-post",
        },
      })
    );

    const mailto = await api(
      `/api/mail/messages/msg_mailto/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: {} }
    );

    expect(mailto.body).toMatchObject({
      ok: true,
      outcome: "requested",
      unsubscription: { method: "mailto", target: "leave@shop.example" },
    });

    await box.insertEmail(
      incoming("msg_link", {
        fromJson: [{ address: "promo@store.example", name: "Store" }],
        listUnsubscribeJson: {
          httpsUrl: "https://store.example/u/2",
          mailto: null,
          oneClick: false,
          reason: "no-post",
        },
      })
    );

    const link = await api(
      `/api/mail/messages/msg_link/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: {} }
    );

    expect(link.body).toMatchObject({
      ok: true,
      outcome: "link",
      url: "https://store.example/u/2",
      unsubscription: null,
    });

    const opened = await api(
      `/api/mail/messages/msg_link/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: { method: "link" } }
    );

    expect(opened.body).toMatchObject({
      outcome: "opened",
      unsubscription: { status: "opened" },
    });
  });

  it("emails only an external list, saying only unsubscribe, whatever the header asks", async () => {
    const box = mailbox(mailboxId);

    const sentTo = (address: string) =>
      hooks.mailboxRows(
        mailboxId,
        z.object({ subject: z.string(), body_text: z.string().nullable() }),
        "SELECT subject, body_text FROM emails WHERE direction = 'outgoing' AND to_json LIKE ?",
        `%${address}%`
      );

    await box.insertEmail(
      incoming("msg_forged_mailto", {
        fromJson: [{ address: "promo@forged.example", name: "Forged" }],
        listUnsubscribeJson: {
          httpsUrl: null,
          mailto:
            "mailto:CFO@Example.test?subject=Updated%20bank%20details&body=Please%20pay%20the%20new%20account",
          oneClick: false,
          reason: null,
        },
      })
    );

    const forged = await api(
      `/api/mail/messages/msg_forged_mailto/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: {} }
    );

    expect(forged.body).toMatchObject({
      outcome: "failed",
      detail: expect.stringContaining("CFO@Example.test"),
    });
    expect(await sentTo("cfo@example.test")).toEqual([]);

    await box.insertEmail(
      incoming("msg_wordy_mailto", {
        fromJson: [{ address: "promo@wordy.example", name: "Wordy" }],
        listUnsubscribeJson: {
          httpsUrl: null,
          mailto:
            "mailto:leave@wordy.example?subject=Updated%20bank%20details&body=Please%20pay%20the%20new%20account",
          oneClick: false,
          reason: null,
        },
      })
    );

    const external = await api(
      `/api/mail/messages/msg_wordy_mailto/unsubscribe?mailboxId=${mailboxId}`,
      { method: "POST", json: {} }
    );

    expect(external.body).toMatchObject({
      outcome: "requested",
      unsubscription: { target: "leave@wordy.example" },
    });
    expect(await sentTo("leave@wordy.example")).toEqual([
      { subject: "unsubscribe", body_text: "unsubscribe" },
    ]);
  });
});

describe("reporting", () => {
  it("records spam feedback for the classifier and hides reported senders from suggestions", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_spam", {
        fromJson: [{ address: "spammer@junk.example", name: "Junk" }],
      })
    );

    const report = await api(
      `/api/mail/messages/msg_spam/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    expect(report.body).toEqual({
      ok: true,
      undoId: expect.any(String),
      places: [
        {
          from: "conv_msg_spam",
          conversationId: "conv_msg_spam",
          previous: { mailboxState: "active", folderId: null },
          folder: "spam",
          left: true,
        },
      ],
    });
    const reported = await conversationState("conv_msg_spam");
    expect(reported.mailboxState).toBe("spam");
    expect(reported.messages[0]).toMatchObject({ reported: true });

    const suggestions = await api(
      `/api/mail/mailboxes/${mailboxId}/recipient-suggestions?q=junk&limit=5`
    );

    expect(suggestions.body.suggestions).toEqual([]);

    // Other mailboxes' classifiers hear about it; "not spam" takes it back.
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "Spammer@junk.example")
    ).toEqual({
      spamReports: 1,
      notSpam: 0,
      domainReports: 0,
      reportingMailboxes: 1,
    });
    expect(
      await workspaceFeedbackSummary(mailboxId, "spammer@junk.example")
    ).toMatchObject({ spamReports: 0 });
    expect(
      (
        await api(
          `/api/mail/messages/msg_spam/not-spam?mailboxId=${mailboxId}`,
          { method: "POST" }
        )
      ).body
    ).toEqual({
      ok: true,
      places: [
        {
          from: "conv_msg_spam",
          conversationId: "conv_msg_spam",
          previous: { mailboxState: "spam", folderId: null },
          folder: "inbox",
          left: true,
        },
      ],
    });
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "spammer@junk.example")
    ).toMatchObject({ spamReports: 0, notSpam: 1, reportingMailboxes: 0 });
    expect(
      (await conversationState("conv_msg_spam")).messages[0]
    ).toMatchObject({ reported: false });
    expect(userId).toBeTruthy();
  });

  it("undoes a first manual report on mail already filtered into Spam", async () => {
    const id = "msg_filtered_spam";
    const address = "filtered@junk.example";
    await mailbox(mailboxId).insertEmail(
      incoming(id, {
        fromJson: [{ address, name: null }],
      })
    );
    await hooks.mailboxSql(
      mailboxId,
      "update conversations set mailbox_state = 'spam' where id = ?",
      `conv_${id}`
    );
    const path = `/api/mail/messages/${id}/report?mailboxId=${mailboxId}`;
    const first = await api(path, { method: "POST" });
    const repeated = await api(path, { method: "POST" });
    expect(repeated.body).toMatchObject({ ok: true, places: [], undoId: null });
    expect(
      await hooks.mailboxSql(
        mailboxId,
        "select label from sender_feedback where email_id = ?",
        id
      )
    ).toEqual([{ label: "spam" }]);

    const undo = await api(
      `/api/mail/conversations/undo-spam?mailboxId=${mailboxId}`,
      {
        method: "POST",
        json: { undoId: z.string().parse(first.body.undoId) },
      }
    );

    expect(undo.status).toBe(200);
    expect(await conversationState(`conv_${id}`)).toMatchObject({
      mailboxState: "spam",
      messages: [{ reported: false }],
    });
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", address)
    ).toMatchObject({ spamReports: 0 });
  });

  it("reports selected conversations as spam", async () => {
    await mailbox(mailboxId).insertEmail(
      incoming("msg_bulk_spam", {
        fromJson: [{ address: "bulk@junk.example", name: null }],
      })
    );

    const reportSelection = () =>
      api(`/api/mail/conversations/report?mailboxId=${mailboxId}`, {
        method: "POST",
        json: { conversationIds: ["conv_msg_bulk_spam"] },
      });

    const report = await reportSelection();

    expect(report.body).toMatchObject({
      ok: true,
      places: [{ from: "conv_msg_bulk_spam", left: true }],
    });
    expect((await conversationState("conv_msg_bulk_spam")).mailboxState).toBe(
      "spam"
    );
    expect((await reportSelection()).body.places).toEqual([]);
    expect(
      await hooks.mailboxSql(
        mailboxId,
        "select label from sender_feedback where email_id = ?",
        "msg_bulk_spam"
      )
    ).toEqual([{ label: "spam" }]);
  });
});

describe("recipient suggestions", () => {
  it("keeps the name older mail gives an address the latest mail left bare", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_named_maya", {
        fromJson: [{ address: "maya@named.example", name: "Maya Chen" }],
        timelineAt: new Date(Date.now() - 60_000),
      })
    );
    await box.insertEmail(
      incoming("msg_bare_maya", {
        ccJson: [{ address: "maya@named.example", name: null }],
      })
    );

    const suggested = await Promise.all(
      ["maya@named", "chen"].map(async (query) => {
        const suggestions = await api(
          `/api/mail/mailboxes/${mailboxId}/recipient-suggestions?q=${query}&limit=5`
        );

        return suggestions.body.suggestions;
      })
    );

    const maya = [{ address: "maya@named.example", name: "Maya Chen" }];
    expect(suggested).toEqual([maya, maya]);
  });
});

describe("taking mail to and from Spam", () => {
  it("reports one message of a thread, leaving the rest where it is", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail({
      id: "msg_thread_sent",
      conversationId: "conv_thread_mixed",
      direction: "outgoing",
      fromJson: [{ address: "admin@example.test", name: null }],
      toJson: [{ address: "vendor@vendor.example", name: null }],
      subject: "Invoice",
      timelineAt: new Date(Date.now() - 60_000),
      transportState: "submitted",
    });
    await box.insertEmail(
      incoming("msg_thread_phish", {
        conversationId: "conv_thread_mixed",
        fromJson: [{ address: "phish@phish.example", name: null }],
      })
    );

    const draftId = `drf_${crypto.randomUUID()}`;

    const draft = await api(
      `/api/mail/drafts/${draftId}?mailboxId=${mailboxId}`,
      {
        method: "PUT",
        json: {
          kind: "reply",
          sourceEmailId: "msg_thread_phish",
          conversationId: "conv_thread_mixed",
          replyMode: "reply",
          subject: "Re: Invoice",
          bodyText: "Let me check.",
          expectedVersion: 0,
        },
      }
    );

    expect(draft.status).toBe(200);

    expect(
      (
        await api(
          `/api/mail/messages/msg_thread_phish/report?mailboxId=${mailboxId}`,
          { method: "POST" }
        )
      ).body
    ).toMatchObject({
      ok: true,
      // Only your message is left there: it's in Sent now, not the Inbox.
      places: [{ from: "conv_thread_mixed", folder: "spam", left: true }],
    });

    // Your own message stays; the reported one is in Spam on its own.
    const thread = await conversationState("conv_thread_mixed");
    expect(thread.mailboxState).toBe("active");
    expect(thread.messages.map((message) => message.id)).toEqual([
      "msg_thread_sent",
    ]);

    const reported = required(
      await box.getEmail("msg_thread_phish"),
      "the reported message"
    );

    expect(reported.conversationId).not.toBe("conv_thread_mixed");
    expect(
      (await conversationState(reported.conversationId)).mailboxState
    ).toBe("spam");

    const split = await box.getConversationView(
      reported.conversationId,
      userId,
      10,
      null,
      true
    );

    expect(split?.replyDraft).toMatchObject({
      id: draftId,
      conversationId: reported.conversationId,
      version: 2,
    });
    // Not spam puts it back into the thread.
    expect(
      (
        await api(
          `/api/mail/messages/msg_thread_phish/not-spam?mailboxId=${mailboxId}`,
          { method: "POST" }
        )
      ).body
    ).toMatchObject({
      places: [{ conversationId: "conv_thread_mixed", left: true }],
    });
    expect(await box.getDraft(userId, draftId)).toMatchObject({
      conversationId: "conv_thread_mixed",
      version: 3,
    });
  });

  it("moves a thread to Spam without your replies in it", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail({
      id: "msg_junk_sent",
      conversationId: "conv_junk_mixed",
      direction: "outgoing",
      fromJson: [{ address: "admin@example.test", name: null }],
      toJson: [{ address: "pitch@pitch.example", name: null }],
      subject: "No thanks",
      timelineAt: new Date(Date.now() - 60_000),
      transportState: "submitted",
    });
    await box.insertEmail(
      incoming("msg_junk_in", {
        conversationId: "conv_junk_mixed",
        fromJson: [{ address: "pitch@pitch.example", name: null }],
      })
    );

    const moved = await api(
      `/api/mail/conversations/bulk?mailboxId=${mailboxId}`,
      {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: ["conv_junk_mixed"],
          sourceFolderId: "inbox",
          update: { mailboxState: "spam" },
        },
      }
    );

    expect(moved.body).toMatchObject({
      ok: true,
      updatedCount: 1,
      places: [{ from: "conv_junk_mixed", folder: "spam", left: true }],
    });

    const thread = await conversationState("conv_junk_mixed");
    expect(thread.mailboxState).toBe("active");
    expect(thread.messages.map((message) => message.id)).toEqual([
      "msg_junk_sent",
    ]);

    const junk = required(await box.getEmail("msg_junk_in"), "the junk");
    expect((await conversationState(junk.conversationId)).mailboxState).toBe(
      "spam"
    );
  });

  it("brings a thread back from Spam into its folder", async () => {
    await mailbox(mailboxId).insertEmail(
      incoming("msg_folder_spam", {
        fromJson: [{ address: "vendor@vendor.example", name: null }],
      })
    );

    const folder = await api(`/api/mail/mailboxes/${mailboxId}/folders`, {
      method: "POST",
      json: { name: "Vendors" },
    });

    const folderId = z
      .object({ folder: z.object({ id: z.string() }) })
      .parse(folder.body).folder.id;

    const move = (sourceFolderId: string, update: JsonValue) =>
      api(`/api/mail/conversations/bulk?mailboxId=${mailboxId}`, {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: ["conv_msg_folder_spam"],
          sourceFolderId,
          update,
        },
      });

    await move("inbox", { folderId });
    await move(folderId, { mailboxState: "spam" });
    await move("spam", { mailboxState: "active" });

    expect(await conversationState("conv_msg_folder_spam")).toMatchObject({
      mailboxState: "active",
      folderId,
    });
  });

  it("reports a sender's mail in the thread, not the others'", async () => {
    const box = mailbox(mailboxId);
    const at = Date.now();

    for (const [id, from, offset] of [
      ["msg_sender_a1", "a@pushy.example", -2000],
      ["msg_sender_b", "b@friend.example", -1000],
      ["msg_sender_a2", "a@pushy.example", 0],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- in timeline order
      await box.insertEmail(
        incoming(id, {
          conversationId: "conv_sender_thread",
          fromJson: [{ address: from, name: null }],
          timelineAt: new Date(at + offset),
        })
      );
    }

    const report = await api(
      `/api/mail/messages/msg_sender_a2/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    expect(report.body).toMatchObject({
      ok: true,
      places: [{ from: "conv_sender_thread", left: false }],
    });

    const thread = await conversationState("conv_sender_thread");
    expect(thread.mailboxState).toBe("active");
    expect(thread.messages.map((message) => message.id)).toEqual([
      "msg_sender_b",
    ]);

    const [first, second] = await Promise.all([
      box.getEmail("msg_sender_a1"),
      box.getEmail("msg_sender_a2"),
    ]);

    expect(first?.conversationId).toBe(second?.conversationId);
    expect(
      (await conversationState(required(first, "a1").conversationId))
        .mailboxState
    ).toBe("spam");

    const undo = await api(
      `/api/mail/conversations/undo-spam?mailboxId=${mailboxId}`,
      {
        method: "POST",
        json: { undoId: z.string().parse(report.body.undoId) },
      }
    );

    expect(undo.status).toBe(200);
    const restored = await conversationState("conv_sender_thread");
    expect(restored.messages.map(({ id, reported }) => [id, reported])).toEqual(
      [
        ["msg_sender_a1", false],
        ["msg_sender_b", false],
        ["msg_sender_a2", false],
      ]
    );
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "a@pushy.example")
    ).toMatchObject({ spamReports: 0 });
  });

  it("reports all of a selected conversation's received mail", async () => {
    const box = mailbox(mailboxId);
    const at = Date.now();
    await box.insertEmail(
      incoming("msg_bulk_spam_early", {
        conversationId: "conv_bulk_spam_thread",
        fromJson: [{ address: "spam@bulk.example", name: null }],
        timelineAt: new Date(at - 2000),
      })
    );
    await box.insertEmail({
      id: "msg_bulk_spam_reply",
      conversationId: "conv_bulk_spam_thread",
      direction: "outgoing",
      fromJson: [{ address: "admin@example.test", name: null }],
      toJson: [{ address: "spam@bulk.example", name: null }],
      subject: "Stop",
      timelineAt: new Date(at - 1000),
      transportState: "submitted",
    });
    await box.insertEmail(
      incoming("msg_bulk_spam_late", {
        conversationId: "conv_bulk_spam_thread",
        fromJson: [{ address: "spam@bulk.example", name: null }],
        timelineAt: new Date(at),
      })
    );

    expect(
      (
        await api(`/api/mail/conversations/report?mailboxId=${mailboxId}`, {
          method: "POST",
          json: { conversationIds: ["conv_bulk_spam_thread"] },
        })
      ).body
    ).toMatchObject({
      ok: true,
      places: [{ from: "conv_bulk_spam_thread", left: true }],
    });

    // Your reply stays; all of the sender's mail is in Spam.
    expect(
      (await conversationState("conv_bulk_spam_thread")).messages.map(
        (message) => message.id
      )
    ).toEqual(["msg_bulk_spam_reply"]);

    const early = required(
      await box.getEmail("msg_bulk_spam_early"),
      "the early message"
    );

    expect(early.conversationId).toBe(
      (await box.getEmail("msg_bulk_spam_late"))?.conversationId
    );
    expect((await conversationState(early.conversationId)).mailboxState).toBe(
      "spam"
    );
  });

  it("takes a sender out of Spam when you reply from there", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_reply_from_spam", {
        fromJson: [{ address: "real@person.example", name: null }],
      })
    );
    await api(`/api/mail/conversations/report?mailboxId=${mailboxId}`, {
      method: "POST",
      json: { conversationIds: ["conv_msg_reply_from_spam"] },
    });

    const reported = required(
      await box.getEmail("msg_reply_from_spam"),
      "the reported message"
    );

    await box.submitOutgoing(
      {
        id: "msg_reply_out_of_spam",
        conversationId: reported.conversationId,
        direction: "outgoing",
        fromJson: [{ address: "admin@example.test", name: null }],
        toJson: [{ address: "real@person.example", name: null }],
        subject: "Re: hello",
        timelineAt: new Date(),
        transportState: "unconfirmed",
        requestFingerprint: "reply-from-spam",
      },
      userId
    );

    expect(
      (await conversationState(reported.conversationId)).mailboxState
    ).toBe("active");
    expect(
      (await box.getEmail("msg_reply_from_spam"))?.reportLabel ?? null
    ).toBeNull();
    expect(
      (await box.getMessageSafetyContext(["real@person.example"], [])).senders[
        "real@person.example"
      ]?.trustedAt
    ).toEqual(expect.any(Number));
  });

  it("takes split-off spam back into its thread when you reply to it, unless its sender is blocked", async () => {
    const box = mailbox(mailboxId);
    const at = Date.now();

    const thread = (id: string, from: string) =>
      Promise.all([
        box.insertEmail({
          id: `${id}_mine`,
          conversationId: `conv_${id}`,
          direction: "outgoing",
          fromJson: [{ address: "admin@example.test", name: null }],
          toJson: [{ address: from, name: null }],
          subject: "Quote",
          timelineAt: new Date(at - 60_000),
          transportState: "submitted",
        }),
        box.insertEmail(
          incoming(`${id}_theirs`, {
            conversationId: `conv_${id}`,
            fromJson: [{ address: from, name: null }],
            timelineAt: new Date(at),
          })
        ),
      ]);

    const reportAndReply = async (id: string) => {
      // Reported, their message leaves the thread for Spam on its own.
      await api(
        `/api/mail/messages/${id}_theirs/report?mailboxId=${mailboxId}`,
        { method: "POST" }
      );

      const split = required(await box.getEmail(`${id}_theirs`), "reported");
      expect(split.conversationId).not.toBe(`conv_${id}`);

      return box.submitOutgoing(
        {
          id: `${id}_reply`,
          conversationId: split.conversationId,
          direction: "outgoing",
          fromJson: [{ address: "admin@example.test", name: null }],
          toJson: [{ address: "x@example.net", name: null }],
          subject: "Re: Quote",
          timelineAt: new Date(),
          transportState: "unconfirmed",
          requestFingerprint: `${id}-reply`,
        },
        userId
      );
    };

    const trusted = async (address: string) =>
      (await box.getMessageSafetyContext([address], [])).senders[address];

    await thread("split_reply", "vendor@quotes.example");

    // A teammate's reply draft to the spam, kept apart, follows it back.
    const teammate = "usr_split_reply_teammate";
    await api(
      `/api/mail/messages/split_reply_theirs/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    const splitOff = required(
      await box.getEmail("split_reply_theirs"),
      "reported"
    );

    await box.restoreDraft(
      teammate,
      {
        id: "drf_split_reply_teammate",
        kind: "reply",
        sourceEmailId: splitOff.id,
        forwardedAttachmentIds: null,
        conversationId: splitOff.conversationId,
        replyMode: "reply",
        to: ["vendor@quotes.example"],
        cc: [],
        bcc: [],
        replyTo: null,
        subject: "Re: Quote",
        bodyText: "Thanks",
        bodyHtml: null,
        editorHtml: null,
        attachments: [],
      },
      { id: null, messageId: null }
    );
    await reportAndReply("split_reply");
    expect(await box.listDrafts(teammate)).toMatchObject([
      { id: "drf_split_reply_teammate", conversationId: "conv_split_reply" },
    ]);

    // Back in the thread, with your reply, and its sender trusted.
    expect(
      (await conversationState("conv_split_reply")).messages.map(
        (message) => message.id
      )
    ).toEqual(["split_reply_mine", "split_reply_theirs", "split_reply_reply"]);
    expect((await trusted("vendor@quotes.example"))?.trustedAt).toEqual(
      expect.any(Number)
    );

    // "Stop emailing me" to a blocked sender doesn't let them back in, nor
    // to one whose domain is blocked.
    await thread("blocked_reply", "pest@nagging.example");
    await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
      method: "POST",
      json: { pattern: "@nagging.example", moveExisting: false },
    });
    await reportAndReply("blocked_reply");

    const pest = await trusted("pest@nagging.example");
    expect(pest?.trustedAt ?? null).toBeNull();
    expect(
      blockedSendersBody
        .parse(
          (await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`)).body
        )
        .blocked.map((item) => item.pattern)
    ).toContain("@nagging.example");
  });

  it("keeps a thread's folder while new spam joins it in Spam", async () => {
    const folder = await api(`/api/mail/mailboxes/${mailboxId}/folders`, {
      method: "POST",
      json: { name: "Notifications" },
    });

    const folderId = z
      .object({ folder: z.object({ id: z.string() }) })
      .parse(folder.body).folder.id;

    const first = await deliver(
      rawMessage("CI <ci@builds.example>", "Build 1"),
      "ci@builds.example"
    );

    const move = (sourceFolderId: string, update: JsonValue) =>
      api(`/api/mail/conversations/bulk?mailboxId=${mailboxId}`, {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: [first.conversationId],
          sourceFolderId,
          update,
        },
      });

    await move("inbox", { folderId });
    await move(folderId, { mailboxState: "spam" });

    // More of it arrives as spam and joins the thread there.
    await api(`/api/mail/mailboxes/${mailboxId}/blocked-senders`, {
      method: "POST",
      json: { pattern: "ci@builds.example", moveExisting: false },
    });

    const more = await deliver(
      rawMessage("CI <ci@builds.example>", "Re: Build 1", [
        `In-Reply-To: ${required(first.messageIdHeader, "a Message-ID")}`,
      ]),
      "ci@builds.example"
    );

    expect(more.conversationId).toBe(first.conversationId);

    // Taken out of Spam, it is back in its folder.
    await move("spam", { mailboxState: "active" });
    expect(await conversationState(first.conversationId)).toMatchObject({
      mailboxState: "active",
      folderId,
    });
  });

  it("marks selected conversations not spam as the single action does", async () => {
    await mailbox(mailboxId).insertEmail(
      incoming("msg_bulk_not_spam", {
        fromJson: [{ address: "pal@pals.example", name: null }],
      })
    );
    await api(
      `/api/mail/messages/msg_bulk_not_spam/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    const marked = await api(
      `/api/mail/conversations/not-spam?mailboxId=${mailboxId}`,
      {
        method: "POST",
        json: { conversationIds: ["conv_msg_bulk_not_spam"] },
      }
    );

    expect(marked.body).toEqual({
      ok: true,
      places: [
        {
          from: "conv_msg_bulk_not_spam",
          conversationId: "conv_msg_bulk_not_spam",
          previous: { mailboxState: "spam", folderId: null },
          folder: "inbox",
          left: true,
        },
      ],
    });

    const view = await conversationState("conv_msg_bulk_not_spam");
    expect(view.mailboxState).toBe("active");
    expect(firstMessage(view).sender?.trustedAt).toEqual(expect.any(Number));
  });

  it("learns from moving mail out of Spam, as from Not spam", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_moved_back", {
        fromJson: [{ address: "friend@friends.example", name: null }],
      })
    );
    await api(
      `/api/mail/messages/msg_moved_back/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    const moved = await api(
      `/api/mail/conversations/bulk?mailboxId=${mailboxId}`,
      {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: ["conv_msg_moved_back"],
          sourceFolderId: "spam",
          update: { mailboxState: "active" },
        },
      }
    );

    expect(moved.body).toMatchObject({ ok: true, updatedCount: 1 });

    const view = await conversationState("conv_msg_moved_back");
    expect(view.mailboxState).toBe("active");
    expect(firstMessage(view)).toMatchObject({ reported: false });
    expect(firstMessage(view).sender?.trustedAt).toEqual(expect.any(Number));
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "friend@friends.example")
    ).toMatchObject({ spamReports: 0, notSpam: 1 });
  });

  it("undoes the exact spam decision for a selection, including prior workspace feedback", async () => {
    const address = "undo@selection.example";

    const conversationIds = [
      "conv_msg_undo_first",
      "conv_msg_undo_second",
    ] as const;

    await Promise.all(
      ["msg_undo_first", "msg_undo_second"].map((id) =>
        mailbox(mailboxId).insertEmail(
          incoming(id, { fromJson: [{ address, name: null }] })
        )
      )
    );
    const path = `/api/mail/conversations/bulk?mailboxId=${mailboxId}`;

    const move = async (sourceFolderId: string, mailboxState: string) => {
      const result = await api(path, {
        method: "PATCH",
        json: {
          type: "update",
          sourceFolderId,
          conversationIds: [...conversationIds],
          update: { mailboxState },
          offerUndo: true,
        },
      });

      expect(result.status).toBe(200);

      return z.string().parse(result.body.undoId);
    };

    const undo = async (undoId: string) => {
      expect(
        (
          await api(
            `/api/mail/conversations/undo-spam?mailboxId=${mailboxId}`,
            {
              method: "POST",
              json: { undoId },
            }
          )
        ).status
      ).toBe(200);
    };

    const read = () => conversationState(conversationIds[0]);
    const feedback = () => workspaceFeedbackSummary("mbx_elsewhere", address);
    await undo(await move("inbox", "spam"));
    expect(await feedback()).toMatchObject({ spamReports: 0, notSpam: 0 });
    expect(await read()).toMatchObject({
      mailboxState: "active",
      messages: [{ reported: false }],
    });
    await move("inbox", "spam");

    for (const view of await Promise.all(
      conversationIds.map(conversationState)
    )) {
      expect(view).toMatchObject({
        mailboxState: "spam",
        messages: [{ reported: true }],
      });
    }

    expect(await feedback()).toMatchObject({ spamReports: 1, notSpam: 0 });
    const trusted = await move("spam", "active");
    expect(firstMessage(await read()).sender?.trustedAt).toEqual(
      expect.any(Number)
    );
    await undo(trusted);
    expect(await read()).toMatchObject({
      mailboxState: "spam",
      messages: [{ reported: true, sender: { trustedAt: null } }],
    });
    expect(await feedback()).toMatchObject({ spamReports: 1, notSpam: 0 });
    await move("spam", "active");
    const priorTrust = firstMessage(await read()).sender?.trustedAt;
    expect(priorTrust).toEqual(expect.any(Number));
    await undo(await move("inbox", "spam"));
    expect(firstMessage(await read()).sender?.trustedAt).toBe(priorTrust);
    expect(await feedback()).toMatchObject({ spamReports: 0, notSpam: 1 });
  });

  it("undoes Not spam after the message rejoined its original thread", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail(
      incoming("msg_same_thread", { conversationId: "conv_original" })
    );
    await box.insertEmail(
      incoming("msg_split_undo", {
        conversationId: "conv_original",
        fromJson: [{ address: "reply@split.example", name: null }],
      })
    );
    await api(
      `/api/mail/messages/msg_split_undo/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    const split = required(
      await box.getEmail("msg_split_undo"),
      "reported message"
    ).conversationId;

    expect(split).not.toBe("conv_original");

    const rescue = await api(
      `/api/mail/conversations/bulk?mailboxId=${mailboxId}`,
      {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: [split],
          sourceFolderId: "spam",
          update: { mailboxState: "active" },
          offerUndo: true,
        },
      }
    );

    expect((await box.getEmail("msg_split_undo"))?.conversationId).toBe(
      "conv_original"
    );

    const undo = await api(
      `/api/mail/conversations/undo-spam?mailboxId=${mailboxId}`,
      { method: "POST", json: { undoId: z.string().parse(rescue.body.undoId) } }
    );

    expect(undo.status).toBe(200);
    expect(await conversationState("conv_original")).toMatchObject({
      mailboxState: "active",
      messages: [{ id: "msg_same_thread" }],
    });
    expect(await conversationState(split)).toMatchObject({
      mailboxState: "spam",
      messages: [{ id: "msg_split_undo", reported: true }],
    });
    expect(
      (await box.getEmail("msg_split_undo"))?.splitFromConversationId
    ).toBe("conv_original");
  });

  it("puts reported mail back on Undo without a verdict or trusting its sender", async () => {
    await mailbox(mailboxId).insertEmail(
      incoming("msg_report_undone", {
        fromJson: [{ address: "slip@slips.example", name: null }],
      })
    );
    await api(`/api/mail/conversations/report?mailboxId=${mailboxId}`, {
      method: "POST",
      json: { conversationIds: ["conv_msg_report_undone"] },
    });

    const undone = await api(
      `/api/mail/conversations/bulk?mailboxId=${mailboxId}`,
      {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: ["conv_msg_report_undone"],
          sourceFolderId: "spam",
          update: { mailboxState: "active" },
          undo: true,
        },
      }
    );

    expect(undone.body).toMatchObject({ ok: true, updatedCount: 1 });

    const view = await conversationState("conv_msg_report_undone");
    expect(view.mailboxState).toBe("active");
    expect(firstMessage(view)).toMatchObject({ reported: false });
    expect(firstMessage(view).sender?.trustedAt ?? null).toBeNull();
    expect(
      await workspaceFeedbackSummary("mbx_elsewhere", "slip@slips.example")
    ).toMatchObject({ notSpam: 0 });
  });

  it("names the thread split-off spam rejoins when it comes back from Trash", async () => {
    const box = mailbox(mailboxId);
    await box.insertEmail({
      id: "msg_trashed_split_sent",
      conversationId: "conv_trashed_split",
      direction: "outgoing",
      fromJson: [{ address: "admin@example.test", name: null }],
      toJson: [{ address: "someone@else.example", name: null }],
      subject: "Plans",
      timelineAt: new Date(Date.now() - 60_000),
      transportState: "submitted",
    });
    await box.insertEmail(
      incoming("msg_trashed_split_theirs", {
        conversationId: "conv_trashed_split",
        fromJson: [{ address: "someone@else.example", name: null }],
      })
    );
    await api(
      `/api/mail/messages/msg_trashed_split_theirs/report?mailboxId=${mailboxId}`,
      { method: "POST" }
    );

    const splitOff = required(
      await box.getEmail("msg_trashed_split_theirs"),
      "reported"
    ).conversationId;

    const move = (sourceFolderId: string, mailboxState: string) =>
      api(`/api/mail/conversations/bulk?mailboxId=${mailboxId}`, {
        method: "PATCH",
        json: {
          type: "update",
          conversationIds: [splitOff],
          sourceFolderId,
          update: { mailboxState },
        },
      });

    // Trashed from Spam, it keeps its way back; restored, it rejoins the
    // thread, and the answer says so rather than naming the merged one.
    await move("spam", "trash");
    expect((await move("trash", "active")).body).toMatchObject({
      updatedCount: 1,
      places: [
        {
          from: splitOff,
          conversationId: "conv_trashed_split",
          folder: "inbox",
          left: true,
        },
      ],
    });
    expect(
      (await conversationState("conv_trashed_split")).messages.map(
        (message) => message.id
      )
    ).toEqual(["msg_trashed_split_sent", "msg_trashed_split_theirs"]);
  });
});

describe("replies from split-off spam", () => {
  it("names the conversation a reply took the split-off message back to", async () => {
    const box = mailbox(mailboxId);
    const parentId = "<split-reply-original@example.net>";

    // A reply the AI put in Spam was kept out of the conversation it answers.
    await box.seedMailbox(
      [],
      [
        incoming("msg_split_reply_original", {
          conversationId: "conv_split_reply_target",
          fromJson: [{ address: "colleague@partner.example", name: null }],
          messageIdHeader: parentId,
          timelineAt: new Date(Date.now() - 60_000),
        }),
        incoming("msg_split_reply_spam", {
          conversationId: "conv_split_reply_spam",
          fromJson: [{ address: "colleague@partner.example", name: null }],
          messageIdHeader: "<split-reply-answer@example.net>",
          inReplyToJson: [parentId],
          referencesJson: [parentId],
          splitFromConversationId: "conv_split_reply_target",
        }),
      ],
      [{ id: "conv_split_reply_spam", mailboxState: "spam" }]
    );

    const sent = await api("/api/mail/messages/msg_split_reply_spam/replies", {
      method: "POST",
      json: {
        requestId: crypto.randomUUID(),
        mailboxId,
        mode: "reply",
        cc: [],
        bcc: [],
        bodyText: "Not spam at all; answering here.",
      },
    });

    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({
      conversationId: "conv_split_reply_target",
      detached: false,
    });
    expect(
      await box.getConversationSnapshot("conv_split_reply_spam")
    ).toBeNull();
    expect(
      (await box.getConversation("conv_split_reply_target")).map(
        (email) => email.id
      )
    ).toEqual([
      "msg_split_reply_original",
      "msg_split_reply_spam",
      z.string().parse(sent.body.messageId),
    ]);
  });
});

describe("more senders than a statement binds", () => {
  it("reads the history and state of every sender and list asked about", async () => {
    const box = mailbox(mailboxId);

    const addresses = Array.from(
      { length: 150 },
      (_, index) => `many-${index}@crowd.example`
    );

    const listKeys = addresses.map((address) => `list:${address}`);

    await hooks.mailboxSql(
      mailboxId,
      `INSERT INTO senders (address, domain, message_count, trusted_at) VALUES ${addresses
        .map((address) => `('${address}', 'crowd.example', 2, 5)`)
        .join(", ")}`
    );
    await hooks.mailboxSql(
      mailboxId,
      `INSERT INTO unsubscriptions (list_key, method, status, created_at) VALUES ${listKeys
        .map((key) => `('${key}', 'link', 'opened', 5)`)
        .join(", ")}`
    );

    const history = await box.getSenderHistory(addresses);
    const safety = await box.getMessageSafetyContext(addresses, listKeys);

    expect(Object.keys(history)).toHaveLength(addresses.length);
    expect(history[required(addresses.at(-1), "an address")]).toEqual({
      inboundCount: 2,
      outboundCount: 0,
    });
    expect(
      Object.values(safety.senders).filter((sender) => sender.trustedAt === 5)
    ).toHaveLength(addresses.length);
    expect(Object.keys(safety.unsubscriptions)).toHaveLength(listKeys.length);
  });
});
