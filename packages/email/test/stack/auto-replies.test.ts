import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { inboundMessageId } from "@open-workspace/email/worker/mail/inbound.ts";
import { z } from "zod";

import { sessionCookie } from "./cookies.ts";
import { readJson } from "./json.ts";
import { drainInbound } from "./mail-flow-helpers.ts";
import { pollUntil } from "./poll.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";
let adminId = "";
let primaryId = "";
let memberCookie = "";
let memberMailboxId = "";
let teamId = "";
let teamInboxId = "";
let aliasId = "";

function call(
  cookie: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const headers = new Headers({ cookie, origin });

  if (init.json !== undefined) headers.set("content-type", "application/json");

  return worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );
}

type AddressInput = {
  address: string;
  displayName: string;
  ownerUserId: string | null;
  teamId: string | null;
  delivery: "inbox" | "list" | "alias";
  aliasOf?: string;
  listPosting?: "anyone" | "workspace";
};

type AutoReplyMessageBody = { enabled: boolean; html: string; text: string };

type AutoReplyBody = {
  enabled?: boolean;
  startsAt?: string;
  endsAt?: string;
  inside: AutoReplyMessageBody;
  outside: AutoReplyMessageBody;
};

async function createAddress(json: AddressInput) {
  const response = await call(adminCookie, "/api/admin/mailboxes", {
    method: "POST",
    json: { listPosting: "workspace", ...json },
  });

  expect(response.status).toBe(201);

  return (await readJson(response, z.looseObject({ mailboxId: z.string() })))
    .mailboxId;
}

/** Uploads `bytes` as a PNG through the composer's upload flow; its upload id. */
async function uploadImage(cookie: string, mailboxId: string, bytes: string) {
  const intent = await readJson(
    await call(cookie, `/api/mail/uploads?mailboxId=${mailboxId}`, {
      method: "POST",
      json: {
        filename: "away.png",
        contentType: "image/png",
        size: bytes.length,
      },
    }),
    z.looseObject({
      upload: z.looseObject({
        id: z.string(),
        uploadUrl: z.string(),
        headers: z.record(z.string(), z.string()),
      }),
    })
  );

  const put = await fetch(intent.upload.uploadUrl, {
    method: "PUT",
    headers: intent.upload.headers,
    body: bytes,
  });

  expect(put.status).toBe(200);
  await put.arrayBuffer();

  const complete = await call(
    cookie,
    `/api/mail/uploads/${intent.upload.id}/complete?mailboxId=${mailboxId}`,
    { method: "POST" }
  );

  expect(complete.status).toBe(200);
  await complete.json();

  return intent.upload.id;
}

const message = (text: string, enabled = true) => ({
  enabled,
  html: `<p>${text}</p>`,
  text,
});

/**
 * Mail as Email Routing hands it over, through the real inbound route,
 * DMARC-verified, from `envelopeFrom` (the bounce address; `from` unless set).
 */
async function deliver(input: {
  from: string;
  to: string;
  id: string;
  headers?: string[];
  envelopeFrom?: string;
  /** SPF's answer for the envelope sender (default pass). */
  spf?: "pass" | "fail";
}) {
  const domain = input.from.split("@")[1];
  const envelopeFrom = input.envelopeFrom ?? input.from;

  const { rejection } = await hooks.email({
    from: envelopeFrom,
    to: input.to,
    raw: [
      `Received: from mail.${domain} (192.0.2.10)`,
      `        by cloudflare-email.net (cloudflare) id ${crypto.randomUUID().slice(0, 12)}`,
      `        for <${input.to}>; Sat, 31 Oct 2026 10:00:00 +0000`,
      `Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=${domain} policy.dmarc=reject; spf=${input.spf ?? "pass"} smtp.mailfrom=${envelopeFrom}`,
      `From: <${input.from}>`,
      `To: ${input.to}`,
      "Subject: Are you around?",
      `Message-ID: <${input.id}>`,
      ...(input.headers ?? []),
      "",
      "Hello",
    ].join("\r\n"),
  });

  expect(rejection).toBeUndefined();
  await drainInbound(primaryId);
}

const logRow = z.object({
  sender_address: z.string(),
  last_outbound_message_id: z.string().nullable(),
});

function answered(mailboxId: string) {
  return hooks.mailboxRows(
    mailboxId,
    logRow,
    "SELECT sender_address, last_outbound_message_id FROM auto_reply_log ORDER BY sender_address"
  );
}

/** Waits until `senders` were each answered (Email Sending gave a Message-ID). */
async function answeredSenders(senders: string[]) {
  return required(
    await pollUntil(
      async () => {
        const rows = await answered(primaryId);

        return senders.every((sender) =>
          rows.some(
            (row) =>
              row.sender_address === sender && row.last_outbound_message_id
          )
        )
          ? rows.map((row) => row.sender_address)
          : null;
      },
      { failure: `${senders.join(", ")} got no auto-reply` }
    ),
    "the replies went out"
  );
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = sessionCookie(bootstrap);

  adminId = required(
    await env.DB.prepare("SELECT id FROM users WHERE role = 'admin'").first<{
      id: string;
    }>(),
    "the bootstrap creates an admin"
  ).id;

  primaryId = required(
    await env.DB.prepare(
      "SELECT id FROM mailboxes WHERE owner_user_id = ? AND is_primary = 1"
    )
      .bind(adminId)
      .first<{ id: string }>(),
    "the admin has a primary mailbox"
  ).id;

  const invitation = await call(adminCookie, "/api/admin/invitations", {
    method: "POST",
    json: { name: "Member", email: "member@example.test" },
  });

  expect(invitation.status).toBe(201);

  const { accessLink } = await readJson(
    invitation,
    z.looseObject({ accessLink: z.looseObject({ userId: z.string() }) })
  );

  await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(accessLink.userId)
    .run();

  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: accessLink.userId }),
    })
  );

  memberCookie = sessionCookie(login);
  await login.json();

  memberMailboxId = required(
    await env.DB.prepare(
      "SELECT id FROM mailboxes WHERE owner_user_id = ? AND is_primary = 1"
    )
      .bind(accessLink.userId)
      .first<{ id: string }>(),
    "the member has a primary mailbox"
  ).id;

  const team = await call(adminCookie, "/api/admin/teams", {
    method: "POST",
    json: {
      name: "Support",
      slug: "support",
      description: null,
      members: [{ userId: adminId, permissions: ["send_mail"] }],
    },
  });

  expect(team.status).toBe(201);
  teamId = (await readJson(team, z.looseObject({ teamId: z.string() }))).teamId;

  teamInboxId = await createAddress({
    address: "support@example.test",
    displayName: "Support",
    ownerUserId: null,
    teamId,
    delivery: "inbox",
  });

  aliasId = await createAddress({
    address: "billing@example.test",
    displayName: "Billing",
    ownerUserId: adminId,
    teamId: null,
    delivery: "alias",
    aliasOf: primaryId,
  });
});

describe("auto-replies", () => {
  it("are for an address's owner, People and Teams admins, and only mailboxes", async () => {
    const own = await readJson(
      await call(memberCookie, "/api/mail/auto-replies"),
      z.object({ mailboxes: z.array(z.looseObject({ id: z.string() })) })
    );

    // Settings lists the member's own mailbox, not team inboxes.
    expect(own.mailboxes.map((row) => row.id)).toEqual([memberMailboxId]);

    const statuses = (cookie: string, ids: string[]) =>
      Promise.all(
        ids.map(async (id) => {
          const response = await call(
            cookie,
            `/api/mail/mailboxes/${id}/auto-reply`
          );

          await response.json();

          return response.status;
        })
      );

    expect(
      await statuses(memberCookie, [
        memberMailboxId,
        primaryId,
        teamInboxId,
        aliasId,
      ])
    ).toEqual([200, 403, 403, 404]);

    // The admin manages people and teams.
    expect(await statuses(adminCookie, [memberMailboxId, teamInboxId])).toEqual(
      [200, 200]
    );

    const forbidden = await call(
      memberCookie,
      `/api/mail/mailboxes/${teamInboxId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("Away"),
          outside: message("Away"),
        },
      }
    );

    expect(forbidden.status).toBe(403);
    await forbidden.json();
  });

  it("skip mail that went to Spam", async () => {
    const on = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("In the office soon"),
          outside: message("Away until Monday"),
        },
      }
    );

    expect(on.status).toBe(200);
    await on.json();

    await mailbox(primaryId).blockSender("zed@outside.test", false);
    await deliver({
      from: "zed@outside.test",
      to: "admin@example.test",
      id: "zed-1@outside.test",
    });

    const blocked = required(
      await mailbox(primaryId).getEmailByMessageId("<zed-1@outside.test>"),
      "zed's message arrived"
    );

    const [conversation] = await hooks.mailboxSql(
      primaryId,
      "SELECT mailbox_state FROM conversations WHERE id = ?",
      blocked.conversationId
    );

    expect(conversation).toEqual({ mailbox_state: "spam" });

    // Rules run first: mail a rule throws away gets no reply either.
    const rule = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/rules`,
      {
        method: "POST",
        json: {
          name: "Noise",
          conditions: [{ type: "from", op: "domain", value: "noise.test" }],
          actions: [{ type: "trash" }],
        },
      }
    );

    expect(rule.status).toBe(201);
    await rule.json();
    await deliver({
      from: "bot@noise.test",
      to: "admin@example.test",
      id: "noise-1@noise.test",
    });

    const trashed = required(
      await mailbox(primaryId).getEmailByMessageId("<noise-1@noise.test>"),
      "the noise arrived"
    );

    expect(
      await hooks.mailboxSql(
        primaryId,
        "SELECT mailbox_state FROM conversations WHERE id = ?",
        trashed.conversationId
      )
    ).toEqual([{ mailbox_state: "trash" }]);

    // Its delivery finished, auto-reply check included (drainInbound), and
    // sent nothing.
    expect(await answered(primaryId)).toEqual([]);
  });

  it("never answer an unreadable message, also when its delivery is finished again", async () => {
    const id = `delivery_${crypto.randomUUID()}`;
    const rawObjectKey = `test/${id}/raw.eml`;

    await env.MAIL_STORAGE.put(
      rawObjectKey,
      [
        "Authentication-Results: mx.cloudflare.net; dmarc=pass header.from=outside.test policy.dmarc=reject; spf=pass smtp.mailfrom=unread@outside.test",
        "From: <unread@outside.test>",
        "To: admin@example.test",
        "Subject: Are you around?",
        `Message-ID: <${id}@outside.test>`,
        "",
        "Hello",
      ].join("\r\n")
    );

    const box = mailbox(primaryId);
    // The push queue is down, so finishing the stand-in fails at its
    // notification and the delivery stays queued.
    await box.testFake({ push: "fail" });

    try {
      await box.enqueueInbound({
        id,
        mailboxId: primaryId,
        rawObjectKey,
        envelopeFrom: "unread@outside.test",
        envelopeTo: "admin@example.test",
        receivedAt: Date.now(),
      });
      // Every attempt so far got the alarm killed: it is stored unread.
      await hooks.mailboxSql(
        primaryId,
        "UPDATE pending_inbound SET unfinished_attempts = 99 WHERE id = ?",
        id
      );
      await pollUntil(
        async () => {
          await hooks.runAlarm(primaryId);

          return box.getEmail(inboundMessageId(id));
        },
        { failure: "The stand-in was not stored" }
      );
      expect(
        await hooks.mailboxSql(
          primaryId,
          "SELECT id FROM pending_inbound WHERE id = ?",
          id
        )
      ).toEqual([{ id }]);
    } finally {
      await box.testFake({});
    }

    // The next wake finishes the stored stand-in.
    await hooks.mailboxSql(
      primaryId,
      "UPDATE pending_inbound SET next_attempt_at = 0 WHERE id = ?",
      id
    );
    await drainInbound(primaryId);
    expect(
      await hooks.mailboxSql(
        primaryId,
        "SELECT id FROM pending_inbound WHERE id = ?",
        id
      )
    ).toEqual([]);

    // Its delivery finished, auto-reply check included, and sent nothing.
    expect(
      (await answered(primaryId)).map((row) => row.sender_address)
    ).not.toContain("unread@outside.test");
  });

  it("answer by delivery: direct, alias and plus address, not catch-all or list copies", async () => {
    const refused = (json: AutoReplyBody) =>
      call(adminCookie, `/api/mail/mailboxes/${primaryId}/auto-reply`, {
        method: "PUT",
        json,
      }).then(async (response) => {
        await response.json();

        return response.status;
      });

    // On without a message, with both off, or ending before it starts.
    expect(
      await refused({
        enabled: true,
        inside: message("", true),
        outside: message("Away"),
      })
    ).toBe(400);
    expect(
      await refused({
        enabled: true,
        inside: message("Hi", false),
        outside: message("Away", false),
      })
    ).toBe(400);
    expect(
      await refused({
        enabled: true,
        startsAt: "2026-06-10T00:00:00Z",
        endsAt: "2026-06-01T00:00:00Z",
        inside: message("Hi"),
        outside: message("Away"),
      })
    ).toBe(400);

    const imageId = "away@openworkspace.local";
    const upload = await uploadImage(adminCookie, primaryId, "away-png");

    const saved = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("In the office soon", false),
          outside: {
            ...message("Away until Monday"),
            html: `<p>Away until Monday</p><img src="cid:${imageId}">`,
            images: [{ uploadId: upload, contentId: imageId }],
            uploadMailboxId: primaryId,
          },
        },
      }
    );

    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      status: "active",
      settings: {
        enabled: true,
        replyIntervalDays: 4,
        inside: { enabled: false },
        outside: {
          enabled: true,
          audience: "everyone",
          images: [{ contentId: imageId, contentType: "image/png" }],
        },
      },
    });

    // A text-only edit must still validate against the mailbox's current switch.
    expect(
      await refused({ inside: message("", true), outside: message("Away") })
    ).toBe(400);

    const image = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply/images/${encodeURIComponent(imageId)}`
    );

    expect(image.status).toBe(200);
    expect(await image.text()).toBe("away-png");

    // Make the admin's mailbox the domain's catch-all.
    const catchAll = await call(
      adminCookie,
      `/api/admin/mailboxes/${primaryId}`,
      { method: "PATCH", json: { displayName: "Admin", catchAll: true } }
    );

    expect(catchAll.status).toBe(200);
    await catchAll.json();

    const list = await createAddress({
      address: "design@example.test",
      displayName: "Design",
      ownerUserId: null,
      teamId,
      delivery: "list",
      listPosting: "anyone",
    });

    expect(list).toBeTruthy();

    await deliver({
      from: "ana@outside.test",
      to: "admin@example.test",
      id: "a@x",
    });
    await deliver({
      from: "bob@outside.test",
      to: "billing@example.test",
      id: "b@x",
    });
    await deliver({
      from: "cy@outside.test",
      to: "admin+shop@example.test",
      id: "c@x",
    });
    await deliver({
      from: "di@outside.test",
      to: "nobody@example.test",
      id: "d@x",
    });
    // A copy of a workspace list's post, a list from elsewhere, and a
    // colleague while the inside message is off.
    await deliver({
      from: "eve@outside.test",
      to: "design@example.test",
      id: "e@x",
    });
    await deliver({
      from: "fay@outside.test",
      to: "admin@example.test",
      id: "f@x",
      headers: ["List-Id: <news.outside.test>"],
    });
    await deliver({
      from: "member@example.test",
      to: "admin@example.test",
      id: "g@x",
    });

    expect(await mailbox(primaryId).getEmailByMessageId("<e@x>")).toMatchObject(
      { listPostAddress: "design@example.test" }
    );

    expect(
      await answeredSenders([
        "ana@outside.test",
        "bob@outside.test",
        "cy@outside.test",
      ])
    ).toEqual(["ana@outside.test", "bob@outside.test", "cy@outside.test"]);
    // The catch-all's mail (to nobody@) isn't answered.
    expect(
      (await answered(primaryId)).map((row) => row.sender_address)
    ).not.toContain("di@outside.test");

    // Another message from Ana within the interval, however she spells her
    // address, gets no second reply.
    const before = await answered(primaryId);

    await deliver({
      from: "Ana@outside.test",
      to: "admin@example.test",
      id: "a2@x",
    });
    expect(await answered(primaryId)).toEqual(before);

    // The banner's Turn off keeps the messages.
    const off = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      { method: "PATCH", json: { enabled: false } }
    );

    expect(await off.json()).toMatchObject({
      status: "off",
      settings: { outside: { html: expect.stringContaining("Away") } },
    });
  });

  it("answer only people the mailbox wrote to by their From address, at their envelope address", async () => {
    const sent = await call(adminCookie, "/api/mail/messages", {
      method: "POST",
      json: {
        requestId: crypto.randomUUID(),
        mailboxId: primaryId,
        to: ["known@partner.test"],
        subject: "Hello",
        bodyText: "Hi",
      },
    });

    expect(sent.status).toBe(201);
    await sent.json();

    const saved = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("Back soon", false),
          outside: { ...message("Away"), audience: "knownSenders" },
        },
      }
    );

    expect(saved.status).toBe(200);
    await saved.json();

    // Forwarded on the way: a rewritten (SRS) envelope sender, the person in From.
    await deliver({
      from: "known@partner.test",
      envelopeFrom: "srs0=k1=pt=partner.test=known@relay.test",
      to: "admin@example.test",
      id: "known-1@partner.test",
    });
    await deliver({
      from: "stranger@partner.test",
      to: "admin@example.test",
      id: "stranger-1@partner.test",
    });

    expect(
      await answeredSenders(["srs0=k1=pt=partner.test=known@relay.test"])
    ).toEqual(["srs0=k1=pt=partner.test=known@relay.test"]);
  });

  it("give the inside message only to a colleague's own address", async () => {
    const saved = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("At the offsite, call me"),
          outside: message("Away", false),
        },
      }
    );

    expect(saved.status).toBe(200);
    await saved.json();

    // A colleague's signed message resent by someone else: the reply would
    // go to them, so it gets neither message.
    await deliver({
      from: "member@example.test",
      envelopeFrom: "replay@outside.test",
      to: "admin@example.test",
      id: "replay-1@example.test",
    });
    await deliver({
      from: "member@example.test",
      to: "admin@example.test",
      id: "member-1@example.test",
    });

    expect(await answeredSenders(["member@example.test"])).not.toContain(
      "replay@outside.test"
    );
  });

  it("never answer an envelope sender nothing proves", async () => {
    const saved = await call(
      adminCookie,
      `/api/mail/mailboxes/${primaryId}/auto-reply`,
      {
        method: "PUT",
        json: {
          enabled: true,
          inside: message("Back soon", false),
          outside: message("Away"),
        },
      }
    );

    expect(saved.status).toBe(200);
    await saved.json();

    // Signed for the sender's own domain, the reply aimed at someone else.
    await deliver({
      from: "attacker@evil.test",
      envelopeFrom: "victim@victim.test",
      spf: "fail",
      to: "admin@example.test",
      id: "backscatter-1@evil.test",
    });
    await deliver({
      from: "writer@honest.test",
      to: "admin@example.test",
      id: "honest-1@honest.test",
    });

    expect(await answeredSenders(["writer@honest.test"])).not.toContain(
      "victim@victim.test"
    );
  });
});
