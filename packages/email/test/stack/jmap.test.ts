import { describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import {
  internet,
  MCP_TEST_ORIGIN,
  mcpAccessToken,
} from "@open-workspace/core/testing";
import { MAX_COMPOSER_ATTACHMENT_BYTES } from "@open-workspace/email/shared/mail.ts";
import {
  composerUploadFinalKey,
  composerUploadMetaKey,
} from "@open-workspace/email/worker/mail/uploads.ts";
import PostalMime from "postal-mime";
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
import { jsonValue, readJson } from "./json.ts";
import type { JsonValue } from "./json.ts";
import { pollUntil } from "./poll.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const origin = MCP_TEST_ORIGIN;

/** An object that could not be created, updated or destroyed, and why. */
const setError = z.looseObject({ type: z.string() });

/** A /set answer, with the parts the tests read. */
const setResult = z.looseObject({
  oldState: z.string().nullish(),
  newState: z.string().nullish(),
  created: z.record(z.string(), z.looseObject({ id: z.string() })).nullish(),
  updated: z.record(z.string(), z.looseObject({}).nullable()).nullish(),
  destroyed: z.array(z.string()).nullish(),
  notCreated: z.record(z.string(), setError).nullish(),
  notUpdated: z.record(z.string(), setError).nullish(),
});

/** An EmailSubmission/set answer: each submission names the email it sent. */
const submissionSetResult = z.looseObject({
  created: z.record(z.string(), z.looseObject({ emailId: z.string() })),
});

/** What the push service is sent: a verification (with its code) or a state change. */
const pushBody = z.looseObject({ verificationCode: z.string().optional() });

/** The `name=value` pair of the session cookie a mock sign-in sets. */
function sessionCookie(response: Response) {
  const [cookie] = required(
    response.headers.get("set-cookie"),
    "the sign-in sets a session cookie"
  ).split(";", 1);

  return required(cookie, "Set-Cookie starts with name=value");
}

describe("JMAP", () => {
  it("serves mail to OAuth clients with mail scopes", async () => {
    const bootstrap = await worker.fetch(
      new Request(`${origin}/api/auth/mock/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Jay Map", email: "jay@example.test" }),
      })
    );

    const cookie = sessionCookie(bootstrap);
    expect(bootstrap.status).toBe(200);

    // Without a token, the client learns where to sign in.
    const anonymous = await worker.fetch(new Request(`${origin}/jmap/session`));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/jmap"
    );

    const metadata = await worker.fetch(
      new Request(`${origin}/.well-known/oauth-protected-resource/jmap`)
    );

    expect(await metadata.json()).toMatchObject({
      resource: `${origin}/jmap`,
      scopes_supported: [
        "mail.read",
        "mail.send",
        "mail.organize",
        "urn:ietf:params:oauth:scope:mail",
        "offline_access",
      ],
    });

    const { accessToken, scope } = await mcpAccessToken(cookie, {
      scope: "mail.read mail.send mail.organize",
      resource: `${origin}/jmap`,
    });

    expect(scope).toBe("mail.read mail.send mail.organize");

    // Asked here or on a mail domain, where a mail app looks first: the workspace's own address.
    for (const asked of [origin, "http://secondary.test"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
      const wellKnown = await worker.fetch(
        new Request(`${asked}/.well-known/jmap`, { redirect: "manual" })
      );

      expect(wellKnown.headers.get("location")).toBe(`${origin}/jmap/session`);
    }

    const sessionResponse = await worker.fetch(
      new Request(`${origin}/jmap/session`, {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    );

    const session = await readJson(
      sessionResponse,
      z.object({
        primaryAccounts: z.record(z.string(), z.string()),
        accounts: z.record(
          z.string(),
          z.looseObject({ name: z.string(), isPersonal: z.boolean() })
        ),
        apiUrl: z.string(),
      })
    );

    const accountId = required(
      session.primaryAccounts["urn:ietf:params:jmap:mail"],
      "the session has a primary mail account"
    );

    expect(session.accounts[accountId]).toMatchObject({
      name: "jay@example.test",
      isPersonal: true,
    });
    expect(session.apiUrl).toBe(`${origin}/jmap/api`);

    const [page, last, children, emptyPage] = await jmap(accessToken, [
      [
        "Mailbox/query",
        { accountId, filter: { parentId: null }, position: 1, limit: 1 },
        "page",
      ],
      ["Mailbox/query", { accountId, position: -1 }, "last"],
      [
        "Mailbox/query",
        { accountId, filter: { parentId: "inbox" } },
        "children",
      ],
      ["Mailbox/query", { accountId, limit: 0 }, "empty"],
    ]);

    expect(args(page)).toMatchObject({ ids: ["sent"], position: 1, total: 6 });
    expect(args(last)).toMatchObject({ ids: ["trash"], position: 5 });
    expect(args(children)).toMatchObject({ ids: [], total: 0 });
    expect(args(emptyPage)).toMatchObject({ ids: [], total: 6 });

    const rawKey = `mailboxes/${accountId}/raw/jmap.eml`;
    const htmlKey = `mailboxes/${accountId}/messages/msg_jmap_1/body.html`;
    await env.MAIL_STORAGE.put(htmlKey, "<p>План</p>");
    await env.MAIL_STORAGE.put(
      rawKey,
      "Subject: Quarterly plan\r\n\r\nThe plan is attached."
    );
    await mailbox(accountId).seedMailbox(
      [],
      [
        {
          id: "msg_jmap_1",
          conversationId: "conv_jmap",
          direction: "incoming",
          fromJson: [{ address: "ada@example.net", name: "Ada" }],
          toJson: [{ address: "jay@example.test", name: null }],
          subject: "Quarterly plan",
          preview: "The plan is attached.",
          bodyText: "The plan is attached.",
          // What follows the first quote, which the parser keeps apart.
          quotedText:
            "On Mon, Bob wrote:\n> Can you send the quarterly figures?",
          timelineAt: new Date("2026-10-30T10:00:00Z"),
          transportState: "received",
          rawMimeR2Key: rawKey,
          bodyHtmlR2Key: htmlKey,
        },
        {
          id: "msg_jmap_2",
          conversationId: "conv_other",
          direction: "incoming",
          fromJson: [{ address: "bob@example.net", name: "Иван" }],
          toJson: [{ address: "jay@example.test", name: "Ольга" }],
          ccJson: [{ address: "copy@example.net", name: null }],
          subject: "Годовой Отчёт",
          bodyText: "Tomorrow?",
          timelineAt: new Date("2026-10-31T10:00:00Z"),
          transportState: "received",
        },
      ]
    );

    const headerQuery = (filter: Record<string, string>, callId: string) =>
      ["Email/query", { accountId, filter }, callId] satisfies MethodCall;

    const [match, copy, jsonKey, infix] = await jmap(accessToken, [
      headerQuery({ subject: "отч", from: "иван", to: "ольга" }, "headers"),
      headerQuery({ subject: "отч", to: "copy@example.net" }, "cc"),
      headerQuery({ subject: "отч", from: "address" }, "json"),
      headerQuery({ subject: "чёт" }, "infix"),
    ]);

    expect(args(match).ids).toEqual(["msg_jmap_2"]);

    for (const response of [copy, jsonKey, infix]) {
      expect(args(response).ids).toEqual([]);
    }

    const [mailboxes, query, emails, names, unread] = await jmap(accessToken, [
      ["Mailbox/get", { accountId, ids: null }, "m"],
      [
        "Email/query",
        {
          accountId,
          calculateTotal: true,
          // Found below the quote, by the start of a word, as in the app.
          filter: { inMailbox: "inbox", text: "figur" },
          sort: [{ property: "receivedAt" }],
        },
        "q",
      ],
      [
        "Email/get",
        {
          accountId,
          "#ids": { resultOf: "q", name: "Email/query", path: "/ids" },
          properties: [
            "subject",
            "from",
            "mailboxIds",
            "keywords",
            "threadId",
            "bodyValues",
            "textBody",
            "htmlBody",
          ],
          fetchTextBodyValues: true,
        },
        "g",
      ],
      [
        "Mailbox/get",
        { accountId, ids: ["spam"], properties: ["name", "role"] },
        "names",
      ],
      [
        "Mailbox/get",
        { accountId, ids: ["inbox"], properties: ["unreadEmails"] },
        "unread",
      ],
    ]);

    const inbox = result(mailboxes, getResult).list.find(
      (entry) => entry.role === "inbox"
    );

    expect(inbox).toMatchObject({
      id: "inbox",
      totalEmails: 2,
      unreadEmails: 2,
    });
    expect(result(names, getResult).list).toEqual([
      { id: "spam", name: "Spam", role: "junk" },
    ]);
    expect(result(unread, getResult).list).toEqual([
      { id: "inbox", unreadEmails: 2 },
    ]);
    expect(args(query)).toMatchObject({ ids: ["msg_jmap_1"], total: 1 });
    expect(result(emails, getResult).list[0]).toMatchObject({
      id: "msg_jmap_1",
      subject: "Quarterly plan",
      from: [{ name: "Ada", email: "ada@example.net" }],
      mailboxIds: { inbox: true },
      keywords: {},
      threadId: "conv_jmap",
      bodyValues: {
        text: {
          value:
            "The plan is attached.\n\nOn Mon, Bob wrote:\n> Can you send the quarterly figures?",
        },
      },
    });

    const message = required(
      result(emails, getResult).list[0],
      "message with body parts"
    );

    expect(
      await downloadPart(
        accessToken,
        accountId,
        firstPart.parse(message.textBody)
      )
    ).toBe(
      "The plan is attached.\n\nOn Mon, Bob wrote:\n> Can you send the quarterly figures?"
    );
    expect(
      await downloadPart(
        accessToken,
        accountId,
        firstPart.parse(message.htmlBody)
      )
    ).toBe("<p>План</p>");

    const [limited, whole] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_jmap_1"],
          properties: ["bodyStructure", "bodyValues"],
          fetchHTMLBodyValues: true,
          maxBodyValueBytes: 6,
        },
        "limited",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_jmap_1"],
          properties: ["bodyValues"],
          fetchAllBodyValues: true,
          maxBodyValueBytes: 512,
        },
        "whole",
      ],
    ]);

    expect(result(limited, getResult).list[0]).toMatchObject({
      bodyStructure: {
        type: "multipart/alternative",
        subParts: [{ partId: "text" }, { partId: "html", size: 15 }],
      },
      bodyValues: { html: { value: "<p>П", isTruncated: true } },
    });
    expect(result(whole, getResult).list[0]).toMatchObject({
      bodyValues: { html: { value: "<p>План</p>", isTruncated: false } },
    });

    const [set, after, thread] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: {
            msg_jmap_1: {
              "keywords/$seen": true,
              "mailboxIds/inbox": null,
              "mailboxIds/archive": true,
            },
          },
        },
        "s",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_jmap_1"],
          properties: ["mailboxIds", "keywords"],
        },
        "a",
      ],
      ["Thread/get", { accountId, ids: ["conv_jmap"] }, "t"],
    ]);

    const updated = result(set, setResult);
    expect(updated).toMatchObject({ updated: { msg_jmap_1: null } });
    expect(updated.oldState).not.toBe(updated.newState);
    expect(result(after, getResult).list[0]).toMatchObject({
      mailboxIds: { archive: true },
      keywords: { $seen: true },
    });
    expect(result(thread, getResult).list).toEqual([
      { id: "conv_jmap", emailIds: ["msg_jmap_1"] },
    ]);

    const [unsupported] = await jmap(accessToken, [
      [
        "Email/set",
        { accountId, update: { msg_jmap_2: { "keywords/$flagged": true } } },
        "f",
      ],
    ]);

    expect(result(unsupported, setResult).notUpdated?.msg_jmap_2).toMatchObject(
      {
        type: "invalidProperties",
      }
    );

    const download = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/raw~msg_jmap_1/plan.eml?type=message/rfc822`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      )
    );

    expect(await download.text()).toContain("Quarterly plan");

    const body = {
      to: [{ email: "ada@example.net" }],
      bodyValues: { a: { value: "first" }, b: { value: "second" } },
      textBody: [{ partId: "a" }],
    };

    const [invalid] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            archive: { ...body, mailboxIds: { archive: true } },
            mixed: { ...body, mailboxIds: { drafts: true, archive: true } },
            parts: { ...body, textBody: [{ partId: "a" }, { partId: "b" }] },
            missing: { ...body, htmlBody: [{ partId: "missing" }] },
          },
        },
        "invalid",
      ],
    ]);

    expect(result(invalid, setResult).notCreated).toMatchObject({
      archive: { type: "invalidProperties", properties: ["mailboxIds"] },
      mixed: { type: "invalidProperties", properties: ["mailboxIds"] },
      parts: { type: "invalidProperties", properties: ["textBody"] },
      missing: { type: "invalidProperties", properties: ["htmlBody"] },
    });

    const [identities, created, foundDraft, draftPreview, submitted, implicit] =
      await jmap(accessToken, [
        ["Identity/get", { accountId }, "i"],
        [
          "Email/set",
          {
            accountId,
            create: {
              draft: {
                mailboxIds: { drafts: true },
                to: [{ email: "ada@example.net" }],
                subject: "Re: Quarterly plan",
                bodyValues: {
                  body: {
                    value:
                      "<p>Please confirm the <b>cobaltlantern</b> order.</p>",
                  },
                },
                htmlBody: [{ partId: "body", type: "text/html" }],
              },
            },
          },
          "c",
        ],
        [
          "Email/query",
          { accountId, filter: { inMailbox: "drafts", text: "cobaltlantern" } },
          "findDraft",
        ],
        [
          "Email/get",
          {
            accountId,
            "#ids": {
              resultOf: "findDraft",
              name: "Email/query",
              path: "/ids",
            },
            properties: ["id", "preview"],
          },
          "getDraft",
        ],
        [
          "EmailSubmission/set",
          {
            accountId,
            create: { send: { identityId: accountId, emailId: "#draft" } },
            onSuccessDestroyEmail: ["#send"],
          },
          "x",
        ],
      ]);

    expect(result(identities, getResult).list).toEqual([
      expect.objectContaining({ email: "jay@example.test" }),
    ]);

    const draftId = required(
      result(created, setResult).created?.draft,
      "the draft was created"
    ).id;

    // A draft created in the drafts mailbox is kept until it is sent.
    expect(draftId).toMatch(/^drf_/u);
    expect(args(foundDraft)).toMatchObject({ ids: [draftId] });
    expect(args(draftPreview)).toMatchObject({
      list: [
        { id: draftId, preview: "Please confirm the cobaltlantern order." },
      ],
    });
    expect(required(submitted, "a submission response")[0]).toBe(
      "EmailSubmission/set"
    );

    const sentId = required(
      result(submitted, submissionSetResult).created.send,
      "the submission was created"
    ).emailId;

    expect(implicit).toEqual([
      "Email/set",
      expect.objectContaining({ destroyed: [draftId] }),
      "x",
    ]);

    const [sent, gone, found] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: [sentId],
          properties: ["subject", "mailboxIds", "keywords", "to", "preview"],
        },
        "y",
      ],
      ["Email/get", { accountId, ids: [draftId] }, "g"],
      [
        "Email/query",
        { accountId, filter: { inMailbox: "sent", text: "cobaltlantern" } },
        "q",
      ],
    ]);

    expect(args(found)).toMatchObject({ ids: [sentId] });

    // Sending it deleted the draft.
    expect(args(gone)).toMatchObject({ list: [], notFound: [draftId] });

    // Sent mail is read.
    expect(result(sent, getResult).list[0]).toMatchObject({
      preview: "Please confirm the cobaltlantern order.",
      subject: "Re: Quarterly plan",
      mailboxIds: { sent: true },
      keywords: { $seen: true },
      to: [{ email: "ada@example.net" }],
    });

    // Methods outside mail answer with a method-level error, not a failed request.
    const unknownMethod = await jmap(accessToken, [
      ["Calendar/get", { accountId }, "z"],
    ]);

    expect(unknownMethod[0]).toEqual([
      "error",
      expect.objectContaining({ type: "unknownMethod" }),
      "z",
    ]);
  });

  /** Signs in as the workspace's first person (bootstrapped by the first test). */
  async function signIn(
    scope = "mail.read mail.send mail.organize",
    existingClientId?: string
  ) {
    const admin = z
      .object({ id: z.string() })
      .parse(
        await env.DB.prepare(
          "SELECT id FROM users WHERE role = 'admin'"
        ).first()
      );

    const login = await worker.fetch(
      new Request(`${origin}/api/auth/mock/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: admin.id }),
      })
    );

    const cookie = sessionCookie(login);

    const { accessToken, clientId } = await mcpAccessToken(cookie, {
      clientId: existingClientId,
      scope,
      resource: `${origin}/jmap`,
    });

    const session = await readJson(
      await worker.fetch(
        new Request(`${origin}/jmap/session`, {
          headers: { authorization: `Bearer ${accessToken}` },
        })
      ),
      z.object({
        primaryAccounts: z.record(z.string(), z.string()),
        capabilities: z.record(z.string(), jsonValue),
        accounts: z.record(
          z.string(),
          z.object({
            isReadOnly: z.boolean(),
            accountCapabilities: z.record(z.string(), jsonValue),
          })
        ),
        state: z.string(),
      })
    );

    return {
      accessToken,
      clientId,
      accountId: required(
        session.primaryAccounts["urn:ietf:params:jmap:mail"],
        "the session has a primary mail account"
      ),
      session,
    };
  }

  it("reads and downloads the full HTML of a sent reply, including across the quote boundary", async () => {
    const { accessToken, accountId } = await signIn();
    const id = "msg_jmap_html_reply";
    const key = `mailboxes/${accountId}/messages/${id}/body.html`;
    const authored = "<p>Ответ</p>";
    const prefix = `${authored}<blockquote><pre style="white-space:pre-wrap">`;
    const expected = `${prefix}€ &amp; &lt;5</pre></blockquote>`;

    await env.MAIL_STORAGE.put(key, authored);
    await mailbox(accountId).seedMailbox(
      [],
      [
        {
          id,
          conversationId: "conv_jmap_html_reply",
          direction: "outgoing",
          fromJson: [{ address: "admin@example.test", name: null }],
          requestFingerprint: "local-reply",
          subject: "Budget",
          bodyHtmlR2Key: key,
          quotedText: "€ & <5",
          timelineAt: new Date(),
          transportState: "submitted",
        },
      ]
    );

    const get = {
      accountId,
      ids: [id],
      properties: ["htmlBody", "bodyValues"],
      fetchHTMLBodyValues: true,
    };

    const [full, limited] = await jmap(accessToken, [
      ["Email/get", get, "full"],
      [
        "Email/get",
        {
          ...get,
          maxBodyValueBytes: new TextEncoder().encode(prefix).byteLength + 1,
        },
        "limited",
      ],
    ]);

    const message = required(
      result(full, getResult).list[0],
      "the stored reply"
    );

    expect(message.bodyValues).toMatchObject({
      html: { value: expected, isTruncated: false },
    });
    expect(
      await downloadPart(
        accessToken,
        accountId,
        firstPart.parse(message.htmlBody)
      )
    ).toBe(expected);
    expect(result(limited, getResult).list[0]).toMatchObject({
      bodyValues: { html: { value: prefix, isTruncated: true } },
    });
  });

  async function checkAccountRights(
    { accessToken, accountId, session }: Awaited<ReturnType<typeof signIn>>,
    { organize, submit }: { organize: boolean; submit: boolean }
  ) {
    const account = required(
      session.accounts[accountId],
      "the primary account"
    );

    const submission = "urn:ietf:params:jmap:submission";

    expect(account.isReadOnly).toBe(!organize && !submit);
    expect(Object.hasOwn(account.accountCapabilities, submission)).toBe(submit);

    if (submit) expect(session.primaryAccounts[submission]).toBe(accountId);
    else expect(session.primaryAccounts[submission]).toBeUndefined();

    const [response] = await jmap(accessToken, [
      [
        "Mailbox/get",
        { accountId, ids: ["inbox", "drafts"], properties: ["myRights"] },
        "rights",
      ],
    ]);

    const [inbox, drafts] = result(response, getResult).list;
    expect(inbox).toMatchObject({
      myRights: {
        mayReadItems: true,
        maySubmit: submit,
        mayRemoveItems: organize,
        mayAddItems: organize,
        maySetSeen: organize,
      },
    });
    expect(drafts).toMatchObject({
      myRights: { mayAddItems: submit, maySetSeen: false },
    });
  }

  it("sends uploaded blobs as attachments", async () => {
    const { accessToken, accountId, session } = await signIn();
    expect(session.capabilities["urn:ietf:params:jmap:core"]).toMatchObject({
      maxSizeUpload: 500_000_000,
    });

    const uploaded = await worker.fetch(
      new Request(`${origin}/jmap/upload/${accountId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "text/plain",
        },
        body: "Agenda: budget, hiring.",
      })
    );

    expect(uploaded.status).toBe(201);

    const blob = await readJson(
      uploaded,
      z.object({
        blobId: z.string(),
        size: z.number(),
        type: z.string(),
        accountId: z.string(),
      })
    );

    expect(blob).toMatchObject({ accountId, size: 23, type: "text/plain" });

    const download = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/${blob.blobId}/agenda.txt`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      )
    );

    expect(await download.text()).toBe("Agenda: budget, hiring.");

    const [, submitted] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            draft: {
              to: [{ email: "ada@example.net" }],
              subject: "Agenda",
              bodyValues: { body: { value: "Attached." } },
              textBody: [{ partId: "body", type: "text/plain" }],
              attachments: [
                { blobId: blob.blobId, type: "text/plain", name: "agenda.txt" },
              ],
            },
          },
        },
        "c",
      ],
      [
        "EmailSubmission/set",
        { accountId, create: { send: { emailId: "#draft" } } },
        "x",
      ],
    ]);

    const sentId = required(
      result(submitted, submissionSetResult).created.send,
      "the submission was created"
    ).emailId;

    const [sent] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: [sentId],
          properties: ["attachments", "hasAttachment"],
        },
        "g",
      ],
    ]);

    expect(result(sent, getResult).list[0]).toMatchObject({
      hasAttachment: true,
      attachments: [
        expect.objectContaining({
          name: "agenda.txt",
          type: "text/plain",
          size: 23,
        }),
      ],
    });

    const inlineId = "msg_jmap_inline_signature";
    await mailbox(accountId).insertEmail({
      id: inlineId,
      conversationId: "conv_jmap_inline_signature",
      direction: "incoming",
      fromJson: [{ address: "grace@example.net", name: null }],
      toJson: [{ address: "jay@example.test", name: null }],
      subject: "Agenda with signature",
      bodyText: "Here it is.",
      // Stored as mail from before raw_size and sent_at were kept, and later
      // than the sent message, which has both.
      timelineAt: new Date(Date.now() + 3_600_000),
      transportState: "received",
      attachmentsJson: [
        {
          id: "logo",
          filename: "logo.png",
          contentType: "image/png",
          size: 12,
          contentId: "signature",
          disposition: "inline",
          delivery: "attached",
          r2Key: "test/signature-logo",
          downloadTokenHash: null,
          downloadExpiresAt: null,
        },
      ],
    });

    const [withFiles, withoutFiles, inline] = await jmap(accessToken, [
      [
        "Email/query",
        { accountId, filter: { subject: "Agenda", hasAttachment: true } },
        "yes",
      ],
      [
        "Email/query",
        { accountId, filter: { subject: "Agenda", hasAttachment: false } },
        "no",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: [inlineId],
          properties: ["hasAttachment", "size", "sentAt", "receivedAt"],
        },
        "inline",
      ],
    ]);

    expect(args(withFiles).ids).toContain(sentId);
    expect(args(withFiles).ids).not.toContain(inlineId);
    expect(args(withoutFiles).ids).toContain(inlineId);
    const legacy = result(inline, getResult).list[0];

    // Without a stored size, its text and files stand in, without fetching
    // its source; without a Date, it was sent when it arrived.
    expect(legacy).toMatchObject({
      hasAttachment: false,
      size: "Here it is.".length + 12,
      sentAt: legacy?.receivedAt,
    });

    // Its blob is the message as sent, once Email Sending took it.
    const source = await pollUntil(
      async () => {
        const response = await worker.fetch(
          new Request(
            `${origin}/jmap/download/${accountId}/raw~${sentId}/agenda.eml`,
            { headers: { authorization: `Bearer ${accessToken}` } }
          )
        );

        if (response.ok) return response.text();
        await response.body?.cancel();

        return null;
      },
      { failure: "the sent message's source downloads" }
    );

    expect(source).toContain("Subject: Agenda");
    expect(source).toContain("agenda.txt");

    const [metadata] = await jmap(accessToken, [
      [
        "Email/get",
        { accountId, ids: [sentId], properties: ["size", "sentAt"] },
        "meta",
      ],
    ]);

    expect(result(metadata, getResult).list[0]).toMatchObject({
      size: Buffer.byteLength(source),
      sentAt: (await PostalMime.parse(source)).date,
    });

    const [bySentAt] = await jmap(accessToken, [
      [
        "Email/query",
        {
          accountId,
          filter: { subject: "Agenda" },
          sort: [{ property: "sentAt", isAscending: true }],
        },
        "sorted",
      ],
    ]);

    const sorted = z.array(z.string()).parse(args(bySentAt).ids);
    expect(sorted.indexOf(sentId)).toBeLessThan(sorted.indexOf(inlineId));

    const [rejected] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            other: {
              to: [{ email: "ada@example.net" }],
              bodyValues: { body: { value: "x" } },
              textBody: [{ partId: "body", type: "text/plain" }],
              attachments: [
                {
                  blobId: `upl~upl_${"0".repeat(32)}`,
                  type: "text/plain",
                  name: "missing.txt",
                },
              ],
            },
          },
        },
        "r",
      ],
    ]);

    expect(result(rejected, setResult).notCreated?.other).toMatchObject({
      type: "blobNotFound",
    });
  });

  /** Uploads a raw message and answers its blob id. */
  async function uploadMessage(token: string, accountId: string, raw: string) {
    const uploaded = await worker.fetch(
      new Request(`${origin}/jmap/upload/${accountId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "message/rfc822",
        },
        body: raw,
      })
    );

    expect(uploaded.status).toBe(201);

    return (await readJson(uploaded, z.object({ blobId: z.string() }))).blobId;
  }

  it("refuses an upload of no stated length as soon as it passes the limit", async () => {
    const { accessToken, accountId } = await signIn();
    const sent = MAX_COMPOSER_ATTACHMENT_BYTES + 64 * 1024 * 1024;

    const upload = await hooks.call<{
      status: number;
      read: number;
      body: string;
    }>("worker.streamedJmapUpload", {
      origin,
      token: accessToken,
      accountId,
      size: sent,
    });

    expect(upload.status, upload.body).toBe(413);
    expect(upload.read).toBeGreaterThan(MAX_COMPOSER_ATTACHMENT_BYTES);
    expect(upload.read).toBeLessThan(sent);
  });

  it("re-saves and sends a draft whose uploads expired, from the draft's copy", async () => {
    const { accessToken, accountId } = await signIn();

    // Cross both the encoder's flush boundary and R2 stream chunk boundaries.
    const contents = "Minutes of the meeting.".repeat(9001);

    const uploaded = await worker.fetch(
      new Request(`${origin}/jmap/upload/${accountId}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "text/plain",
        },
        body: contents,
      })
    );

    expect(uploaded.status).toBe(201);

    const { blobId } = await readJson(
      uploaded,
      z.object({ blobId: z.string() })
    );

    const attachment = { blobId, type: "text/plain", name: "minutes.txt" };

    const [saved] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            kept: {
              mailboxIds: { drafts: true },
              keywords: { $draft: true },
              to: [{ email: "ada@example.net" }],
              replyTo: [{ email: "support@example.net" }],
              subject: "Minutes",
              bodyValues: { body: { value: "Attached." } },
              textBody: [{ partId: "body", type: "text/plain" }],
              attachments: [attachment],
            },
          },
        },
        "s",
      ],
    ]);

    const keptId = required(
      result(saved, setResult).created?.kept,
      "the draft was saved"
    ).id;

    // Seven days on, composer-uploads/ expired: only the draft's copy is left.
    const user = z
      .object({ id: z.string() })
      .parse(
        await env.DB.prepare(
          "SELECT id FROM users WHERE role = 'admin'"
        ).first()
      );

    const uploadId = blobId.replace(/^upl~/u, "");

    // The file goes first (its metadata is rewritten as the client names
    // it, so it outlives the file): the blob is the draft's copy.
    await env.MAIL_STORAGE.delete(
      composerUploadFinalKey(accountId, user.id, uploadId)
    );

    const download = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/${blobId}/minutes.txt`,
        {
          headers: { authorization: `Bearer ${accessToken}` },
        }
      )
    );

    expect(await download.text()).toBe(contents);
    await env.MAIL_STORAGE.delete(
      composerUploadMetaKey(accountId, user.id, uploadId)
    );

    const mime = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/draft~${keptId}/minutes.eml`,
        {
          headers: { authorization: `Bearer ${accessToken}` },
        }
      )
    );

    expect(mime.status).toBe(200);

    const parsed = await PostalMime.parse(await mime.arrayBuffer(), {
      attachmentEncoding: "base64",
    });

    expect(parsed.replyTo?.map((address) => address.address)).toEqual([
      "support@example.net",
    ]);
    expect(parsed.attachments.map((file) => file.content)).toEqual([
      Buffer.from(contents).toString("base64"),
    ]);

    // The client saves it again (a new draft) and sends that.
    const [again, submitted] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            again: {
              to: [{ email: "ada@example.net" }],
              replyTo: [{ email: "support@example.net" }],
              subject: "Minutes",
              bodyValues: { body: { value: "Attached." } },
              textBody: [{ partId: "body", type: "text/plain" }],
              attachments: [attachment],
            },
          },
        },
        "c",
      ],
      [
        "EmailSubmission/set",
        { accountId, create: { send: { emailId: "#again" } } },
        "x",
      ],
    ]);

    expect(result(again, setResult).notCreated).toBeFalsy();

    const sentId = required(
      result(submitted, submissionSetResult).created.send,
      "the submission was created"
    ).emailId;

    const sentMail = await mailbox(accountId).getEmail(sentId);
    expect(sentMail?.replyToJson.map(({ address }) => address)).toEqual([
      "support@example.net",
    ]);
    expect(sentMail?.attachmentsJson).toEqual([
      expect.objectContaining({
        filename: "minutes.txt",
        size: contents.length,
      }),
    ]);
    await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [keptId] }, "d"],
    ]);
  });

  const fileInSent = {
    "mailboxIds/drafts": null,
    "mailboxIds/sent": true,
    "keywords/$draft": null,
  };

  async function checkUnsuccessfulSubmission(
    accessToken: string,
    accountId: string
  ) {
    // Lose an attachment between queuing the email and preparing it for delivery.
    await hooks.mailboxSql(
      accountId,
      `CREATE TRIGGER missing_submission_file AFTER INSERT ON emails
      WHEN NEW.subject = 'Delivery status'
      BEGIN UPDATE emails SET attachments_json = '[{"id":"report","filename":"report.txt","r2Key":"missing/report","delivery":"attached","disposition":"attachment","contentType":"text/plain","size":1}]' WHERE id = NEW.id; END`
    );

    const submit = (emailId: string) =>
      [
        "EmailSubmission/set",
        {
          accountId,
          create: { send: { emailId } },
          onSuccessDestroyEmail: ["#send"],
        },
        "send",
      ] satisfies MethodCall;

    const [saved, failed, followup] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            draft: {
              mailboxIds: { drafts: true },
              to: [{ email: "ada@example.net" }],
              subject: "Delivery status",
              textBody: [{ partId: "body" }],
              bodyValues: { body: { value: "Report attached" } },
            },
          },
        },
        "save",
      ],
      submit("#draft"),
    ]);

    await hooks.mailboxSql(accountId, "DROP TRIGGER missing_submission_file");

    const { id } = required(
      result(saved, setResult).created?.draft,
      "saved draft"
    );

    expect(args(failed)).toMatchObject({
      created: null,
      notCreated: {
        send: {
          type: "serverFail",
          description: "Attachment report.txt is missing",
        },
      },
    });
    expect(followup).toBeUndefined();

    // A client reconnecting while the existing attempt has no confirmation.
    await hooks.mailboxSql(
      accountId,
      "UPDATE emails SET transport_state = 'unconfirmed' WHERE subject = 'Delivery status'"
    );

    const [retry, retained, extra] = await jmap(accessToken, [
      submit(id),
      [
        "Email/get",
        { accountId, ids: [id], properties: ["mailboxIds"] },
        "check",
      ],
    ]);

    expect(args(retry)).toMatchObject({
      created: null,
      notCreated: {
        send: {
          type: "serverFail",
          description: expect.stringContaining("not confirmed"),
        },
      },
    });
    expect(result(retained, getResult).list).toEqual([
      { id, mailboxIds: { drafts: true } },
    ]);
    expect(extra).toBeUndefined();
    await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [id] }, "discard"],
    ]);
  }

  async function checkConcurrentSave(accessToken: string, accountId: string) {
    // Order the concurrent save deterministically between queuing the send and the follow-up.
    await hooks.mailboxSql(
      accountId,
      `CREATE TRIGGER edit_after_submission AFTER INSERT ON emails
      WHEN NEW.subject = 'Race follow-up'
      BEGIN UPDATE drafts SET version = version + 1, body_text = 'Newer edit' WHERE subject = NEW.subject; END`
    );

    const [saved, sent, implicit] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            draft: {
              mailboxIds: { drafts: true },
              to: [{ email: "ada@example.net" }],
              subject: "Race follow-up",
              textBody: [{ partId: "body", type: "text/plain" }],
              bodyValues: { body: { value: "Version sent" } },
            },
          },
        },
        "save",
      ],
      [
        "EmailSubmission/set",
        {
          accountId,
          create: { send: { emailId: "#draft" } },
          onSuccessUpdateEmail: { "#send": fileInSent },
          onSuccessDestroyEmail: ["#send"],
        },
        "send",
      ],
    ]);

    const draftId = required(
      result(saved, setResult).created?.draft,
      "saved draft"
    ).id;

    expect(result(sent, submissionSetResult).created.send).toBeDefined();
    expect(args(implicit)).toMatchObject({
      destroyed: null,
      notDestroyed: { [draftId]: { type: "notFound" } },
      notUpdated: { [draftId]: { type: "notFound" } },
    });
    expect(
      await hooks.mailboxSql(
        accountId,
        "SELECT body_text FROM drafts WHERE id = ?",
        draftId
      )
    ).toEqual([{ body_text: "Newer edit" }]);
    await hooks.mailboxSql(accountId, "DROP TRIGGER edit_after_submission");
    await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [draftId] }, "clean"],
    ]);
  }

  it("shares one set of drafts with the web app", async () => {
    const { accessToken, accountId } = await signIn();

    const filter = {
      text: "THINK RESU ПИС",
      to: "grace@example.net",
      hasKeyword: "$seen",
    };

    const [before] = await jmap(accessToken, [
      ["Email/query", { accountId, filter }, "q"],
    ]);

    const sinceQueryState = z.string().parse(args(before).queryState);

    const [created] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          create: {
            note: {
              mailboxIds: { drafts: true },
              keywords: { $draft: true, $seen: true },
              to: [{ email: "grace@example.net" }],
              subject: "Plans",
              bodyValues: {
                body: { value: "Thinking about it — résumé письма" },
              },
              textBody: [{ partId: "body", type: "text/plain" }],
            },
          },
        },
        "c",
      ],
    ]);

    const draftId = required(
      result(created, setResult).created?.note,
      "the draft was created"
    ).id;

    const [found, excluded, missed, changes, unchanged, draftsOnly] =
      await jmap(accessToken, [
        ["Email/query", { accountId, filter, calculateTotal: true }, "q"],
        [
          "Email/query",
          {
            accountId,
            calculateTotal: true,
            filter: { ...filter, inMailboxOtherThan: ["drafts"] },
          },
          "x",
        ],
        [
          "Email/query",
          {
            accountId,
            filter: { inMailbox: "drafts", subject: "Absent subject" },
            calculateTotal: true,
          },
          "m",
        ],
        [
          "Email/queryChanges",
          { accountId, sinceQueryState, filter, calculateTotal: true },
          "c",
        ],
        [
          "Email/queryChanges",
          {
            accountId,
            sinceQueryState,
            filter: { inMailbox: "drafts", subject: "Absent subject" },
            calculateTotal: true,
          },
          "n",
        ],
        [
          "Email/query",
          { accountId, filter: { ...filter, hasKeyword: "$draft" } },
          "d",
        ],
      ]);

    expect(args(draftsOnly)).toMatchObject({ ids: [draftId] });
    expect(args(draftsOnly)).not.toHaveProperty("total");
    expect(args(found)).toMatchObject({ ids: [draftId], total: 1 });
    expect(args(excluded)).toMatchObject({ ids: [], total: 0 });
    expect(args(missed)).toMatchObject({ ids: [], total: 0 });
    expect(args(changes)).toMatchObject({
      added: [{ id: draftId, index: 0 }],
      total: 1,
    });
    expect(args(unchanged)).toMatchObject({ added: [], total: 0 });

    // The web app lists it among the person's drafts.
    const user = z
      .object({ id: z.string() })
      .parse(
        await env.DB.prepare(
          "SELECT id FROM users WHERE role = 'admin'"
        ).first()
      );

    expect(await mailbox(accountId).listDrafts(user.id)).toEqual([
      expect.objectContaining({ id: draftId, subject: "Plans" }),
    ]);

    const [mailboxes, query, got, thread, moved, kept, limited] = await jmap(
      accessToken,
      [
        ["Mailbox/query", { accountId, filter: { role: "drafts" } }, "m"],
        [
          "Email/query",
          { accountId, calculateTotal: true, filter: { inMailbox: "drafts" } },
          "q",
        ],
        [
          "Email/get",
          {
            accountId,
            ids: [draftId],
            properties: [
              "threadId",
              "mailboxIds",
              "keywords",
              "to",
              "subject",
              "textBody",
              "bodyValues",
            ],
            fetchTextBodyValues: true,
          },
          "g",
        ],
        ["Thread/get", { accountId, ids: [draftId] }, "t"],
        [
          "Email/set",
          { accountId, update: { [draftId]: { "mailboxIds/archive": true } } },
          "u",
        ],
        [
          "Email/set",
          { accountId, update: { [draftId]: { "keywords/$seen": true } } },
          "k",
        ],
        [
          "Email/get",
          {
            accountId,
            ids: [draftId],
            properties: ["bodyValues", "bodyStructure"],
            fetchHTMLBodyValues: true,
            maxBodyValueBytes: 19,
          },
          "limited",
        ],
      ]
    );

    expect(result(limited, getResult).list[0]).toMatchObject({
      bodyStructure: { partId: "text", type: "text/plain" },
      bodyValues: { text: { value: "Thinking about it ", isTruncated: true } },
    });
    expect(args(mailboxes)).toMatchObject({ ids: ["drafts"] });
    expect(args(query)).toMatchObject({ ids: [draftId], total: 1 });
    expect(result(got, getResult).list).toEqual([
      expect.objectContaining({
        threadId: draftId,
        mailboxIds: { drafts: true },
        keywords: { $draft: true, $seen: true },
        to: [{ name: null, email: "grace@example.net" }],
        subject: "Plans",
        bodyValues: {
          text: expect.objectContaining({
            value: "Thinking about it — résumé письма",
          }),
        },
      }),
    ]);
    // A draft is a thread of its own.
    expect(args(thread)).toMatchObject({
      list: [{ id: draftId, emailIds: [draftId] }],
      notFound: [],
    });
    const threadState = z.string().parse(args(thread).state);
    // A draft stays in Drafts until it is sent.
    expect(result(moved, setResult).notUpdated?.[draftId]).toMatchObject({
      type: "invalidProperties",
    });
    expect(result(kept, setResult).updated).toEqual({ [draftId]: null });

    expect(
      await downloadPart(
        accessToken,
        accountId,
        firstPart.parse(result(got, getResult).list[0]?.textBody)
      )
    ).toBe("Thinking about it — résumé письма");

    // Its blob is the draft as a message, as it would be sent now.
    const draftSource = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/draft~${draftId}/plans.eml`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      )
    );

    expect(draftSource.headers.get("content-type")).toBe("message/rfc822");
    expect(await draftSource.text()).toContain("Subject: Plans");

    const [destroyed, after, threads] = await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [draftId] }, "d"],
      [
        "Email/query",
        { accountId, calculateTotal: true, filter: { inMailbox: "drafts" } },
        "q",
      ],
      ["Thread/changes", { accountId, sinceState: threadState }, "c"],
    ]);

    expect(result(destroyed, setResult).destroyed).toEqual([draftId]);
    expect(args(after)).toMatchObject({ ids: [], total: 0 });
    expect(args(threads)).toMatchObject({ destroyed: [draftId] });
    await checkConcurrentSave(accessToken, accountId);
    await checkUnsuccessfulSubmission(accessToken, accountId);
  });

  it("shows a folder as a label inside the Inbox, as the app does", async () => {
    const { accessToken, accountId } = await signIn();

    await mailbox(accountId).seedMailbox(
      [
        { id: "fld_clients", name: "Clients", sortOrder: 100 },
        { id: "fld_vendors", name: "Vendors", sortOrder: 101 },
      ],
      [
        {
          id: "msg_label_in",
          conversationId: "conv_label",
          direction: "incoming",
          fromJson: [{ address: "ada@example.net", name: null }],
          toJson: [{ address: "jay@example.test", name: null }],
          subject: "Labelled",
          timelineAt: new Date(),
          transportState: "received",
        },
        {
          id: "msg_label_sent",
          conversationId: "conv_label_sent",
          direction: "outgoing",
          fromJson: [{ address: "jay@example.test", name: null }],
          toJson: [{ address: "ada@example.net", name: null }],
          subject: "Sent and archived",
          timelineAt: new Date(),
          transportState: "submitted",
        },
      ],
      [{ id: "conv_label_sent", mailboxState: "archive" }]
    );

    const [, got, inInbox, inFolder, boxes] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: { msg_label_in: { "mailboxIds/fld_clients": true } },
        },
        "s",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_label_in", "msg_label_sent"],
          properties: ["mailboxIds"],
        },
        "g",
      ],
      ["Email/query", { accountId, filter: { inMailbox: "inbox" } }, "i"],
      ["Email/query", { accountId, filter: { inMailbox: "fld_clients" } }, "f"],
      ["Mailbox/get", { accountId, ids: ["inbox", "fld_clients"] }, "m"],
    ]);

    expect(result(got, getResult).list).toEqual([
      {
        id: "msg_label_in",
        mailboxIds: { inbox: true, fld_clients: true },
      },
      { id: "msg_label_sent", mailboxIds: { sent: true, archive: true } },
    ]);
    expect(args(inInbox).ids).toContain("msg_label_in");
    expect(args(inFolder)).toMatchObject({ ids: ["msg_label_in"] });
    expect(result(boxes, getResult).list).toEqual([
      expect.objectContaining({
        id: "inbox",
        unreadEmails: expect.any(Number),
      }),
      expect.objectContaining({ id: "fld_clients", unreadEmails: 1 }),
    ]);

    // Taking the label off leaves it in the Inbox.
    const [, after] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: { msg_label_in: { "mailboxIds/fld_clients": null } },
        },
        "s",
      ],
      [
        "Email/get",
        { accountId, ids: ["msg_label_in"], properties: ["mailboxIds"] },
        "g",
      ],
    ]);

    expect(result(after, getResult).list).toEqual([
      { id: "msg_label_in", mailboxIds: { inbox: true } },
    ]);

    // Moves as mail apps make them: one Mailbox off, another on.
    const move = async (patch: Record<string, true | null>) => {
      const [set, moved] = await jmap(accessToken, [
        ["Email/set", { accountId, update: { msg_label_in: patch } }, "s"],
        [
          "Email/get",
          { accountId, ids: ["msg_label_in"], properties: ["mailboxIds"] },
          "g",
        ],
      ]);

      expect(result(set, setResult).updated).toEqual({ msg_label_in: null });

      return required(result(moved, getResult).list[0], "the email").mailboxIds;
    };

    await move({ "mailboxIds/fld_clients": true });
    // From the Inbox to another folder.
    expect(
      await move({ "mailboxIds/inbox": null, "mailboxIds/fld_vendors": true })
    ).toEqual({ inbox: true, fld_vendors: true });
    // Archived from the folder's view, and from the Inbox's.
    expect(
      await move({ "mailboxIds/fld_vendors": null, "mailboxIds/archive": true })
    ).toEqual({ archive: true });
    await move({ "mailboxIds/archive": null, "mailboxIds/fld_vendors": true });
    expect(
      await move({ "mailboxIds/inbox": null, "mailboxIds/archive": true })
    ).toEqual({ archive: true });

    // Sent mail deleted, then the delete undone (as mail apps do it).
    const sentTo = async (mailboxIds: Record<string, true>) => {
      const [set, filed] = await jmap(accessToken, [
        [
          "Email/set",
          { accountId, update: { msg_label_sent: { mailboxIds } } },
          "s",
        ],
        [
          "Email/get",
          { accountId, ids: ["msg_label_sent"], properties: ["mailboxIds"] },
          "g",
        ],
      ]);

      expect(result(set, setResult).updated).toEqual({ msg_label_sent: null });

      return required(result(filed, getResult).list[0], "the email").mailboxIds;
    };

    expect(await sentTo({ trash: true })).toEqual({ trash: true });
    expect(await sentTo({ sent: true })).toEqual({ sent: true });
  });

  it("moves only the email named to Junk, with its sender's, and blames that sender", async () => {
    const { accessToken, accountId } = await signIn();
    const at = Date.now();

    const message = (id: string, from: string, offset: number) => ({
      id,
      conversationId: "conv_junk_one",
      direction: "incoming" as const,
      fromJson: [{ address: from, name: null }],
      toJson: [{ address: "jay@example.test", name: null }],
      subject: "Thread",
      timelineAt: new Date(at + offset),
      transportState: "received" as const,
    });

    await mailbox(accountId).seedMailbox(
      [],
      [
        message("msg_junk_a1", "a@spam.example", 0),
        message("msg_junk_b", "b@friend.example", 1000),
        message("msg_junk_a2", "a@spam.example", 2000),
      ],
      []
    );

    const [set, got] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: {
            msg_junk_a2: { "mailboxIds/inbox": null, "mailboxIds/spam": true },
          },
        },
        "s",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_junk_a1", "msg_junk_b", "msg_junk_a2"],
          properties: ["mailboxIds"],
        },
        "g",
      ],
    ]);

    expect(result(set, setResult).updated).toEqual({ msg_junk_a2: null });
    expect(result(got, getResult).list).toEqual([
      { id: "msg_junk_a1", mailboxIds: { spam: true } },
      { id: "msg_junk_b", mailboxIds: { inbox: true } },
      { id: "msg_junk_a2", mailboxIds: { spam: true } },
    ]);

    const senders = await mailbox(accountId).getMessageSafetyContext(
      ["a@spam.example", "b@friend.example"],
      []
    );

    expect(senders.senders["b@friend.example"]?.reportedAt ?? null).toBeNull();
    expect(senders.senders["a@spam.example"]?.reportedAt).toEqual(
      expect.any(Number)
    );
  });

  it("moves one email from Trash to Junk without the rest of the thread", async () => {
    const { accessToken, accountId } = await signIn();
    const at = Date.now();
    const sharedKey = `mailboxes/${accountId}/raw/shared-review.eml`;
    await env.MAIL_STORAGE.put(sharedKey, "Shared source");

    await mailbox(accountId).seedMailbox(
      [],
      [
        {
          id: "msg_trash_junk_mine",
          conversationId: "conv_trash_junk",
          direction: "outgoing",
          fromJson: [{ address: "jay@example.test", name: null }],
          toJson: [{ address: "a@spam.example", name: null }],
          rawMimeR2Key: sharedKey,
          subject: "Thread",
          timelineAt: new Date(at),
          transportState: "submitted",
        },
        {
          id: "msg_trash_junk_a",
          conversationId: "conv_trash_junk",
          direction: "incoming",
          fromJson: [{ address: "a@spam.example", name: null }],
          toJson: [{ address: "jay@example.test", name: null }],
          rawMimeR2Key: sharedKey,
          subject: "Thread",
          timelineAt: new Date(at + 1000),
          transportState: "received",
        },
        {
          id: "msg_trash_junk_b",
          conversationId: "conv_trash_junk",
          direction: "incoming",
          fromJson: [{ address: "b@friend.example", name: null }],
          toJson: [{ address: "jay@example.test", name: null }],
          rawMimeR2Key: sharedKey,
          subject: "Thread",
          timelineAt: new Date(at + 2000),
          transportState: "received",
        },
      ],
      [{ id: "conv_trash_junk", mailboxState: "trash" }]
    );

    const [set, got] = await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: {
            msg_trash_junk_a: {
              "mailboxIds/trash": null,
              "mailboxIds/spam": true,
            },
          },
        },
        "s",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: ["msg_trash_junk_mine", "msg_trash_junk_a", "msg_trash_junk_b"],
          properties: ["mailboxIds"],
        },
        "g",
      ],
    ]);

    expect(result(set, setResult).updated).toEqual({ msg_trash_junk_a: null });
    expect(result(got, getResult).list).toEqual([
      { id: "msg_trash_junk_mine", mailboxIds: { trash: true } },
      { id: "msg_trash_junk_a", mailboxIds: { spam: true } },
      { id: "msg_trash_junk_b", mailboxIds: { trash: true } },
    ]);

    const senders = await mailbox(accountId).getMessageSafetyContext(
      ["a@spam.example", "b@friend.example"],
      []
    );

    expect(senders.senders["b@friend.example"]?.reportedAt ?? null).toBeNull();

    // Delete the newest of the two messages remaining in Trash.
    const [deleted, survivors] = await jmap(accessToken, [
      ["Email/set", { accountId, destroy: ["msg_trash_junk_b"] }, "d"],
      ["Thread/get", { accountId, ids: ["conv_trash_junk"] }, "t"],
    ]);

    expect(args(deleted).destroyed).toEqual(["msg_trash_junk_b"]);
    expect(result(survivors, getResult).list).toEqual([
      { id: "conv_trash_junk", emailIds: ["msg_trash_junk_mine"] },
    ]);
    expect(await mailbox(accountId).getEmail("msg_trash_junk_b")).toBeNull();
    await hooks.runAlarm(accountId);
    expect(await (await env.MAIL_STORAGE.get(sharedKey))?.text()).toBe(
      "Shared source"
    );
  });

  it("threads a reply by its inReplyTo", async () => {
    const { accessToken, accountId } = await signIn();

    await mailbox(accountId).seedMailbox(
      [],
      [
        {
          id: "msg_jmap_question",
          conversationId: "conv_jmap_question",
          direction: "incoming",
          messageIdHeader: "<question@example.net>",
          referencesJson: ["<ancestor@example.net>"],
          fromJson: [{ address: "ada@example.net", name: "Ada" }],
          toJson: [{ address: "jay@example.test", name: null }],
          subject: "A question",
          timelineAt: new Date(),
          transportState: "received",
        },
      ]
    );

    const sentQuery: MethodCall = [
      "Email/query",
      { accountId, filter: { inMailbox: "sent" } },
      "q",
    ];

    const [before, created, refusal, after, submitted, patched] = await jmap(
      accessToken,
      [
        sentQuery,
        [
          "Email/set",
          {
            accountId,
            create: {
              reply: {
                mailboxIds: { drafts: true },
                keywords: { $draft: true, $seen: true },
                to: [{ email: "ada@example.net" }],
                subject: "Re: A question",
                inReplyTo: ["question@example.net"],
                bodyValues: { body: { value: "An answer." } },
                textBody: [{ partId: "body", type: "text/plain" }],
              },
            },
          },
          "c",
        ],
        [
          "EmailSubmission/set",
          {
            accountId,
            create: {
              s: {
                emailId: "#reply",
                identityId: accountId,
                envelope: {
                  mailFrom: { email: "jay@example.test" },
                  rcptTo: [{ email: "delivery@example.test" }],
                },
              },
            },
            onSuccessDestroyEmail: ["#s"],
          },
          "s",
        ],
        sentQuery,
        [
          "EmailSubmission/set",
          {
            accountId,
            create: {
              send: {
                identityId: accountId,
                emailId: "#reply",
                envelope: null,
              },
            },
            onSuccessUpdateEmail: { "#send": { "keywords/$seen": true } },
          },
          "x",
        ],
      ]
    );

    expect(args(refusal)).toMatchObject({
      created: null,
      notCreated: {
        s: { type: "invalidProperties", properties: ["envelope"] },
      },
    });
    expect(args(after).ids).toEqual(args(before).ids);

    const sentId = required(
      result(submitted, submissionSetResult).created.send,
      "the reply was sent"
    ).emailId;

    expect(await mailbox(accountId).getEmail(sentId)).toMatchObject({
      conversationId: "conv_jmap_question",
      inReplyToJson: ["<question@example.net>"],
    });

    // Both the kept draft and the sent reply name it, as JMAP writes ids.
    const draftId = required(
      result(created, setResult).created?.reply,
      "the draft was kept"
    ).id;

    expect(args(patched)).toMatchObject({
      updated: { [draftId]: null },
      destroyed: null,
    });

    const download = await worker.fetch(
      new Request(
        `${origin}/jmap/download/${accountId}/draft~${draftId}/reply.eml`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      )
    );

    expect(download.status).toBe(200);
    const eml = await download.text();
    expect(eml).toContain("In-Reply-To: <question@example.net>\r\n");
    expect(eml).toContain(
      "References: <ancestor@example.net> <question@example.net>\r\n"
    );

    const [replies] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: [draftId, sentId],
          properties: ["inReplyTo", "references"],
        },
        "g",
      ],
    ]);

    expect(
      result(replies, getResult).list.toSorted((a, b) =>
        String(a.id).localeCompare(String(b.id))
      )
    ).toEqual(
      [
        {
          id: draftId,
          inReplyTo: ["question@example.net"],
          references: ["ancestor@example.net", "question@example.net"],
        },
        {
          id: sentId,
          inReplyTo: ["question@example.net"],
          references: ["ancestor@example.net", "question@example.net"],
        },
      ].toSorted((a, b) => a.id.localeCompare(b.id))
    );

    // Filing the same submitted version in Sent consumes the kept draft.
    const [filed, followup, remaining] = await jmap(accessToken, [
      [
        "EmailSubmission/set",
        {
          accountId,
          create: { send: { emailId: draftId } },
          onSuccessUpdateEmail: { "#send": fileInSent },
        },
        "file",
      ],
      [
        "Email/get",
        {
          accountId,
          ids: [draftId, sentId],
          properties: ["mailboxIds", "keywords"],
        },
        "check",
      ],
    ]);

    expect(result(filed, submissionSetResult).created.send?.emailId).toBe(
      sentId
    );
    expect(args(followup)).toMatchObject({
      updated: { [draftId]: null },
      notUpdated: null,
    });
    expect(args(remaining)).toMatchObject({
      notFound: [draftId],
      list: [
        {
          id: sentId,
          mailboxIds: expect.objectContaining({ sent: true }),
          keywords: { $seen: true },
        },
      ],
    });
  });

  it("lets only members who can send delete shared mail for good", async () => {
    await signIn();

    const admin = z
      .object({ id: z.string() })
      .parse(
        await env.DB.prepare(
          "SELECT id FROM users WHERE role = 'admin'"
        ).first()
      );

    const readerId = `usr_jmap_reader_${crypto.randomUUID()}`;
    const teamId = `team_jmap_${crypto.randomUUID()}`;
    const sharedId = `mbx_jmap_shared_${crypto.randomUUID()}`;
    const now = Date.now();

    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users (id, name, email, role, status, created_at, updated_at) VALUES (?, 'Reader', ?, 'member', 'active', ?, ?)"
      ).bind(readerId, `${readerId}@example.test`, now, now),
      env.DB.prepare(
        "INSERT INTO teams (id, name, slug, created_by_user_id, created_at, updated_at) VALUES (?, 'Support', ?, ?, ?, ?)"
      ).bind(teamId, `support-${teamId.slice(-8)}`, admin.id, now, now),
      env.DB.prepare(
        "INSERT INTO team_members (team_id, user_id, permissions, created_at) VALUES (?, ?, '[]', ?)"
      ).bind(teamId, readerId, now),
      env.DB.prepare(
        "INSERT INTO mailboxes (id, local_part, domain, display_name, team_id, created_by_user_id, created_at, updated_at) VALUES (?, 'support', 'example.test', 'Support', ?, ?, ?, ?)"
      ).bind(sharedId, teamId, admin.id, now, now),
    ]);

    await mailbox(sharedId).seedMailbox(
      [],
      [
        {
          id: "msg_shared_trash",
          conversationId: "conv_shared_trash",
          direction: "incoming",
          fromJson: [{ address: "ada@example.net", name: null }],
          toJson: [{ address: "support@example.test", name: null }],
          subject: "Old ticket",
          timelineAt: new Date(now),
          transportState: "received",
        },
      ],
      [{ id: "conv_shared_trash", mailboxState: "trash" }]
    );

    const login = await worker.fetch(
      new Request(`${origin}/api/auth/mock/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: readerId }),
      })
    );

    const { accessToken } = await mcpAccessToken(sessionCookie(login), {
      scope: "mail.read mail.send mail.organize",
      resource: `${origin}/jmap`,
    });

    const [refused] = await jmap(accessToken, [
      [
        "Email/set",
        { accountId: sharedId, destroy: ["msg_shared_trash"] },
        "d",
      ],
    ]);

    expect(args(refused)).toMatchObject({
      destroyed: null,
      notDestroyed: { msg_shared_trash: { type: "forbidden" } },
    });
    expect(await mailbox(sharedId).getEmail("msg_shared_trash")).toMatchObject({
      id: "msg_shared_trash",
    });
  });

  it("imports uploaded messages into a mailbox", async () => {
    const { accessToken, accountId } = await signIn();
    await mailbox(accountId).createFolder("fld_receipts", "Receipts");

    const receipt = await uploadMessage(
      accessToken,
      accountId,
      [
        "From: Shop <orders@shop.example>",
        "To: jay@example.test",
        "Subject: Your receipt",
        "Message-ID: <receipt-1@shop.example>",
        "Date: Mon, 02 Mar 2026 09:00:00 +0000",
        "",
        "Thanks for your order.",
      ].join("\r\n")
    );

    const shipped = await uploadMessage(
      accessToken,
      accountId,
      [
        "From: Shop <orders@shop.example>",
        "To: jay@example.test",
        "Subject: Re: Your receipt",
        "Message-ID: <receipt-2@shop.example>",
        "In-Reply-To: <receipt-1@shop.example>",
        "References: <receipt-1@shop.example>",
        "Date: Tue, 03 Mar 2026 09:00:00 +0000",
        "",
        "Your order has shipped.",
      ].join("\r\n")
    );

    const [imported] = await jmap(accessToken, [
      [
        "Email/import",
        {
          accountId,
          emails: {
            sentWithFolder: {
              blobId: receipt,
              mailboxIds: { sent: true, fld_receipts: true },
            },
            receipt: {
              blobId: receipt,
              mailboxIds: { fld_receipts: true },
              keywords: { $seen: true },
              receivedAt: "2026-03-04T10:30:00Z",
            },
            shipped: {
              blobId: shipped,
              mailboxIds: { inbox: true, fld_receipts: true },
            },
            flagged: {
              blobId: shipped,
              mailboxIds: { inbox: true },
              keywords: { $flagged: true },
            },
            missing: {
              blobId: `upl~upl_${"0".repeat(32)}`,
              mailboxIds: { inbox: true },
            },
          },
        },
        "i",
      ],
    ]);

    const importResult = result(imported, setResult);
    expect(importResult.newState).not.toBe(importResult.oldState);
    expect(importResult.notCreated).toEqual({
      sentWithFolder: expect.objectContaining({
        type: "invalidProperties",
        properties: ["mailboxIds"],
      }),
      flagged: expect.objectContaining({
        type: "invalidProperties",
        properties: ["keywords"],
      }),
      missing: expect.objectContaining({ type: "blobNotFound" }),
    });

    const receiptId = required(
      importResult.created?.receipt,
      "the receipt was imported"
    ).id;

    const shippedId = required(
      importResult.created?.shipped,
      "the shipping note was imported"
    ).id;

    const [got, bySent, byReceived] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: [receiptId, shippedId],
          properties: [
            "subject",
            "mailboxIds",
            "keywords",
            "receivedAt",
            "sentAt",
            "size",
            "threadId",
          ],
        },
        "g",
      ],
      ...(["sentAt", "receivedAt"] as const).map(
        (property) =>
          [
            "Email/query",
            {
              accountId,
              filter: { inMailbox: "fld_receipts" },
              sort: [{ property, isAscending: true }],
            },
            property,
          ] satisfies MethodCall
      ),
    ]);

    expect(args(bySent).ids).toEqual([receiptId, shippedId]);
    expect(args(byReceived).ids).toEqual([shippedId, receiptId]);

    const [first, second] = result(got, getResult).list;
    expect(first).toMatchObject({
      subject: "Your receipt",
      mailboxIds: { fld_receipts: true },
      keywords: { $seen: true },
      receivedAt: "2026-03-04T10:30:00.000Z",
      sentAt: "2026-03-02T09:00:00.000Z",
      size: importResult.created?.receipt?.size,
    });
    expect(second).toMatchObject({
      subject: "Re: Your receipt",
      mailboxIds: { fld_receipts: true },
      keywords: {},
      threadId: required(first, "the receipt was found").threadId,
    });

    // Header-only requests must not transfer stored bodies across the mailbox RPC.
    const metadata = await mailbox(accountId).jmapEmails(
      "reader",
      [shippedId, receiptId],
      ["subject"]
    );

    expect(metadata.emails.map((row) => row.email)).toEqual([
      { id: shippedId, subject: "Re: Your receipt" },
      { id: receiptId, subject: "Your receipt" },
    ]);

    // The same message again is the email already there.
    const [again] = await jmap(accessToken, [
      [
        "Email/import",
        {
          accountId,
          emails: { again: { blobId: receipt, mailboxIds: { inbox: true } } },
        },
        "a",
      ],
    ]);

    expect(result(again, setResult)).toMatchObject({
      created: null,
      notCreated: { again: { type: "alreadyExists", existingId: receiptId } },
    });

    // Drafts are saved with Email/set; an import there would land in Inbox.
    const [intoDrafts] = await jmap(accessToken, [
      [
        "Email/import",
        {
          accountId,
          emails: { draft: { blobId: receipt, mailboxIds: { drafts: true } } },
        },
        "a",
      ],
    ]);

    expect(result(intoDrafts, setResult)).toMatchObject({
      created: null,
      notCreated: {
        draft: { type: "invalidProperties", properties: ["mailboxIds"] },
      },
    });
  });

  it("answers Foo/changes with what changed since a state", async () => {
    const { accessToken, accountId } = await signIn();

    const [mailboxes] = await jmap(accessToken, [
      ["Mailbox/get", { accountId, ids: null }, "m"],
    ]);

    const since = z.string().parse(args(mailboxes).state);

    const upload = await uploadMessage(
      accessToken,
      accountId,
      [
        "From: Lee <lee@example.net>",
        "To: jay@example.test",
        "Subject: Changes",
        "Message-ID: <changes-1@example.net>",
        "Date: Mon, 02 Mar 2026 09:00:00 +0000",
        "",
        "Hello.",
      ].join("\r\n")
    );

    const [imported] = await jmap(accessToken, [
      [
        "Email/import",
        {
          accountId,
          emails: { one: { blobId: upload, mailboxIds: { inbox: true } } },
        },
        "i",
      ],
    ]);

    const emailId = required(
      result(imported, setResult).created?.one,
      "the email was imported"
    ).id;

    const [emailChanges, threadChanges, mailboxChanges] = await jmap(
      accessToken,
      [
        ["Email/changes", { accountId, sinceState: since }, "e"],
        ["Thread/changes", { accountId, sinceState: since }, "t"],
        ["Mailbox/changes", { accountId, sinceState: since }, "b"],
      ]
    );

    const changeResult = z.looseObject({
      oldState: z.string(),
      newState: z.string(),
      hasMoreChanges: z.boolean(),
      created: z.array(z.string()),
      updated: z.array(z.string()),
      destroyed: z.array(z.string()),
    });

    expect(result(emailChanges, changeResult)).toMatchObject({
      oldState: since,
      hasMoreChanges: false,
      created: [emailId],
      updated: [],
      destroyed: [],
    });
    expect(result(threadChanges, changeResult).created).toHaveLength(1);
    expect(result(mailboxChanges, changeResult).updated).toContain("inbox");

    // Every mailbox's counts may have changed, more than the client takes.
    const [fewMailboxes] = await jmap(accessToken, [
      ["Mailbox/changes", { accountId, sinceState: since, maxChanges: 1 }, "b"],
    ]);

    expect(args(fewMailboxes)).toMatchObject({
      type: "cannotCalculateChanges",
    });

    // Read and archived: the same email, updated.
    const afterImport = result(emailChanges, changeResult).newState;

    await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: {
            [emailId]: {
              keywords: { $seen: true },
              mailboxIds: { archive: true },
            },
          },
        },
        "s",
      ],
    ]);

    const [moved, limited, stale] = await jmap(accessToken, [
      ["Email/changes", { accountId, sinceState: afterImport }, "e"],
      ["Email/changes", { accountId, sinceState: since, maxChanges: 1 }, "l"],
      ["Email/changes", { accountId, sinceState: "0" }, "o"],
    ]);

    expect(result(moved, changeResult)).toMatchObject({
      created: [],
      updated: [emailId],
      destroyed: [],
    });
    expect(result(limited, changeResult).created).toEqual([emailId]);
    // A plain counter, as 0.4 gave: the client resyncs.
    expect(required(stale, "an answer")[0]).toBe("error");
    expect(args(stale)).toMatchObject({ type: "cannotCalculateChanges" });

    // More ids than a statement can bind one by one.
    const [many] = await jmap(accessToken, [
      [
        "Email/get",
        {
          accountId,
          ids: [
            emailId,
            ...Array.from({ length: 150 }, (_, index) => `missing_${index}`),
          ],
          properties: ["id"],
        },
        "g",
      ],
    ]);

    expect(result(many, getResult).list).toEqual([{ id: emailId }]);

    // Outside Trash it isn't destroyed: nothing answers "destroyed" for
    // mail that still exists.
    const [refused] = await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [emailId] }, "d"],
    ]);

    expect(result(refused, setResult)).toMatchObject({
      destroyed: null,
      notDestroyed: { [emailId]: { type: "forbidden" } },
    });

    // Deleted for good from Trash: the email and its thread are destroyed.
    const [, threadBefore] = await jmap(accessToken, [
      [
        "Email/set",
        { accountId, update: { [emailId]: { mailboxIds: { trash: true } } } },
        "t",
      ],
      ["Thread/get", { accountId, ids: [] }, "g"],
    ]);

    const beforeDelete = z.string().parse(args(threadBefore).state);

    await jmap(accessToken, [
      ["Email/set", { accountId, destroy: [emailId] }, "d"],
    ]);

    const [threadsGone] = await jmap(accessToken, [
      ["Thread/changes", { accountId, sinceState: beforeDelete }, "c"],
    ]);

    expect(result(threadsGone, changeResult)).toMatchObject({
      updated: [],
      destroyed: [expect.any(String)],
    });
  });

  it("answers Email/queryChanges so a list matches a fresh query", async () => {
    const { accessToken, accountId } = await signIn();

    const message = (id: string, subject: string, extra: string[] = []) =>
      [
        "From: Lee <lee@example.net>",
        "To: jay@example.test",
        `Subject: ${subject}`,
        `Message-ID: <${id}@example.net>`,
        ...extra,
        `Date: Mon, 0${id.length % 9} Mar 2026 09:00:00 +0000`,
        "",
        "Hello.",
      ].join("\r\n");

    async function importAll(emails: Record<string, string>) {
      const blobs = Object.fromEntries(
        await Promise.all(
          Object.entries(emails).map(async ([key, raw]) => [
            key,
            {
              blobId: await uploadMessage(accessToken, accountId, raw),
              mailboxIds: { inbox: true },
              receivedAt: new Date(
                Date.UTC(2026, 2, key.charCodeAt(0) - 96)
              ).toISOString(),
            },
          ])
        )
      );

      const [imported] = await jmap(accessToken, [
        ["Email/import", { accountId, emails: blobs }, "i"],
      ]);

      return result(imported, setResult).created ?? {};
    }

    const first = await importAll({
      a: message("qa", "Plans"),
      b: message("qbb", "Budget"),
      c: message("qccc", "Offsite"),
    });

    const newestFirst = { property: "receivedAt", isAscending: false };

    const query = (
      collapseThreads: boolean,
      byDate: { property: string; isAscending?: boolean } = newestFirst
    ) =>
      [
        "Email/query",
        {
          accountId,
          filter: { inMailbox: "inbox" },
          sort: [byDate],
          collapseThreads,
        },
        collapseThreads ? "threads" : "emails",
      ] satisfies MethodCall;

    const queryResult = z.looseObject({
      queryState: z.string(),
      canCalculateChanges: z.boolean(),
      ids: z.array(z.string()),
    });

    const queries = [
      query(false),
      query(true),
      query(true, { property: "receivedAt" }),
    ];

    const before = (await jmap(accessToken, queries)).map((response) =>
      result(response, queryResult)
    );

    expect(before[0]?.canCalculateChanges).toBe(true);

    // A reply in Plans' thread, a new message, and Budget archived.
    const later = await importAll({
      d: message("qdddd", "Re: Plans", [
        "In-Reply-To: <qa@example.net>",
        "References: <qa@example.net>",
      ]),
      e: message("qeeeee", "Invoice"),
    });

    await jmap(accessToken, [
      [
        "Email/set",
        {
          accountId,
          update: {
            [required(first.b, "Budget").id]: { mailboxIds: { archive: true } },
          },
        },
        "s",
      ],
    ]);

    const changes = z.looseObject({
      newQueryState: z.string(),
      total: z.number(),
      removed: z.array(z.string()),
      added: z.array(z.object({ id: z.string(), index: z.number() })),
    });

    const after = (await jmap(accessToken, queries)).map((response) =>
      result(response, queryResult)
    );

    const oldest = required(after[2], "oldest-first threads").ids;
    const original = required(first.a, "Plans").id;
    const reply = required(later.d, "reply to Plans").id;
    const offsite = required(first.c, "Offsite").id;
    expect(
      oldest.filter((id) => [original, reply, offsite].includes(id))
    ).toEqual([original, offsite]);
    expect(
      after[1]?.ids.filter((id) => [original, reply, offsite].includes(id))
    ).toEqual([reply, offsite]);

    // An anchor is a position in the filtered, collapsed list, even when a
    // position is also supplied. Archived Budget is outside this query.
    const threads = required(after[1], "collapsed thread listing").ids;

    const current = {
      ...query(true)[1],
      sinceQueryState: required(after[1], "current threads").queryState,
    };

    const [idle, counted] = await jmap(accessToken, [
      ["Email/queryChanges", current, "idle"],
      ["Email/queryChanges", { ...current, calculateTotal: true }, "count"],
    ]);

    expect(args(idle)).toMatchObject({
      newQueryState: current.sinceQueryState,
      removed: [],
      added: [],
    });
    expect(args(idle)).not.toHaveProperty("total");
    expect(args(counted)).toMatchObject({
      removed: [],
      added: [],
      total: threads.length,
    });
    const anchor = required(threads[1], "the second listed thread");

    const page = (tag: string, options: Record<string, JsonValue>) =>
      [
        "Email/query",
        { ...query(true)[1], limit: 1, ...options },
        tag,
      ] satisfies MethodCall;

    const pages = await jmap(accessToken, [
      page("next", { anchor, anchorOffset: 1, position: 0 }),
      page("top", { anchor, anchorOffset: -3 }),
      page("last", { position: -1 }),
      page("past", {
        anchor,
        anchorOffset: threads.length,
        calculateTotal: true,
      }),
      page("gone", { anchor: required(first.b, "Budget").id }),
    ]);

    expect(pages.map(([, body]) => body)).toMatchObject([
      { position: 2, ids: [threads[2]] },
      { position: 0, ids: [threads[0]] },
      { position: threads.length - 1, ids: threads.slice(-1) },
      { position: threads.length + 1, ids: [], total: threads.length },
      { type: "anchorNotFound" },
    ]);

    expect(args(pages[2])).not.toHaveProperty("total");

    for (const [index, definition] of queries.entries()) {
      const old = required(before[index], "the earlier query");
      const fresh = required(after[index], "the fresh query");

      // oxlint-disable-next-line eslint/no-await-in-loop -- one query shape after the other
      const [answer] = await jmap(accessToken, [
        [
          "Email/queryChanges",
          {
            ...definition[1],
            sinceQueryState: old.queryState,
            calculateTotal: true,
          },
          "q",
        ],
      ]);

      const { removed, added, total, newQueryState } = result(answer, changes);

      // RFC 8620 §5.6: remove, then insert by index in order.
      const list = old.ids.filter((id) => !removed.includes(id));

      for (const { id, index: at } of added) list.splice(at, 0, id);

      expect(list).toEqual(fresh.ids);
      expect(total).toBe(fresh.ids.length);
      expect(newQueryState).toBe(fresh.queryState);
    }
  });

  it("imports with mail.organize and refuses tokens without it", async () => {
    const organizer = await signIn("mail.read mail.organize");
    const reader = await signIn("mail.read", organizer.clientId);
    await checkAccountRights(organizer, { organize: true, submit: false });
    await checkAccountRights(reader, { organize: false, submit: false });
    expect(reader.session.state).not.toBe(organizer.session.state);

    const note = await uploadMessage(
      organizer.accessToken,
      organizer.accountId,
      "From: Ada <ada@example.net>\r\nSubject: Old note\r\n\r\nFrom last year."
    );

    const [imported] = await jmap(organizer.accessToken, [
      [
        "Email/import",
        {
          accountId: organizer.accountId,
          emails: { note: { blobId: note, mailboxIds: { archive: true } } },
        },
        "i",
      ],
    ]);

    const noteId = required(
      result(imported, setResult).created?.note,
      "the note was imported"
    ).id;

    const [got] = await jmap(organizer.accessToken, [
      [
        "Email/get",
        {
          accountId: organizer.accountId,
          ids: [noteId],
          properties: ["mailboxIds"],
        },
        "g",
      ],
    ]);

    expect(result(got, getResult).list[0]).toMatchObject({
      mailboxIds: { archive: true },
    });

    const sender = await signIn("mail.read mail.send", organizer.clientId);
    await checkAccountRights(sender, { organize: false, submit: true });

    const [refused] = await jmap(sender.accessToken, [
      [
        "Email/import",
        {
          accountId: sender.accountId,
          emails: { note: { blobId: note, mailboxIds: { inbox: true } } },
        },
        "r",
      ],
    ]);

    expect(refused).toEqual([
      "error",
      expect.objectContaining({ type: "forbidden" }),
      "r",
    ]);
  });

  it("verifies push subscriptions and pushes state changes to them", async () => {
    const { accessToken, accountId, session } = await signIn();
    expect(session.capabilities["urn:ietf:params:jmap:webpush-vapid"]).toEqual({
      applicationServerKey: required(
        (await hooks.env("VAPID_PUBLIC_KEY")).VAPID_PUBLIC_KEY,
        "the stack binds a VAPID public key"
      ),
    });

    // The push service, as the Worker reaches it.
    const posts: {
      url: string;
      topic: string | null;
      body: z.output<typeof pushBody>;
    }[] = [];

    internet.handle(async (request) => {
      if (request.target.hostname !== "push.example.net") return undefined;
      posts.push({
        url: request.url,
        topic: request.headers.get("topic"),
        body: pushBody.parse(await request.json()),
      });

      return new Response(null, { status: 201 });
    });

    const [created] = await jmap(accessToken, [
      [
        "PushSubscription/set",
        {
          create: {
            phone: {
              deviceClientId: "phone-1",
              url: "https://push.example.net/jmap/phone-1",
              types: ["Email"],
            },
          },
        },
        "p",
      ],
    ]);

    const subscriptionId = required(
      result(created, setResult).created?.phone,
      "the push subscription was created"
    ).id;

    await pollUntil(() => Promise.resolve(posts.length > 0), {
      timeoutMs: 5000,
      intervalMs: 20,
      failure: "The push service got no verification",
    });

    expect(posts).toHaveLength(1);
    const { verificationCode } = required(posts[0], "a verification post").body;
    expect(posts[0]).toMatchObject({
      url: "https://push.example.net/jmap/phone-1",
      body: { "@type": "PushVerification", pushSubscriptionId: subscriptionId },
    });

    // Unverified subscriptions get nothing.
    await hooks.call("realtime.deliverJmapStateChange", {
      mailboxId: accountId,
      state: "1",
      delivered: true,
    });
    expect(posts).toHaveLength(1);

    const [wrong, right, listed] = await jmap(accessToken, [
      [
        "PushSubscription/set",
        { update: { [subscriptionId]: { verificationCode: "nope" } } },
        "w",
      ],
      [
        "PushSubscription/set",
        {
          update: {
            [subscriptionId]: {
              verificationCode: required(
                verificationCode,
                "the verification has a code"
              ),
            },
          },
        },
        "v",
      ],
      ["PushSubscription/get", { ids: null }, "g"],
    ]);

    expect(result(wrong, setResult).notUpdated?.[subscriptionId]).toMatchObject(
      { type: "invalidProperties" }
    );
    expect(result(right, setResult).updated).toEqual({
      [subscriptionId]: null,
    });
    expect(result(listed, getResult).list).toEqual([
      {
        id: subscriptionId,
        deviceClientId: "phone-1",
        verificationCode,
        expires: expect.any(String),
        types: ["Email"],
      },
    ]);

    // Mail read or moved: EmailDelivery stays, so no "new mail" alert.
    await hooks.call("realtime.deliverJmapStateChange", {
      mailboxId: accountId,
      state: "9",
      delivered: false,
    });
    expect(posts.at(-1)).toMatchObject({
      url: "https://push.example.net/jmap/phone-1",
      body: {
        "@type": "StateChange",
        changed: { [accountId]: { Email: "9", Mailbox: "9", Thread: "9" } },
      },
    });
    expect(required(posts.at(-1), "a state change").body).not.toHaveProperty([
      "changed",
      accountId,
      "EmailDelivery",
    ]);

    // New mail: EmailDelivery moves too.
    await hooks.call("realtime.deliverJmapStateChange", {
      mailboxId: accountId,
      state: "10",
      delivered: true,
    });
    expect(posts.at(-1)).toMatchObject({
      body: { changed: { [accountId]: { EmailDelivery: "10" } } },
    });

    // Under a topic of its own: a later plain change, while the phone is
    // offline, must not replace the one push that says new mail came.
    const plainTopic = required(posts.at(-2), "a plain state change").topic;
    const deliveryTopic = required(posts.at(-1), "a delivery").topic;

    expect(plainTopic).toBeString();
    expect(deliveryTopic).toBeString();
    expect(deliveryTopic).not.toBe(plainTopic);

    const [destroyed] = await jmap(accessToken, [
      ["PushSubscription/set", { destroy: [subscriptionId] }, "d"],
    ]);

    expect(result(destroyed, setResult).destroyed).toEqual([subscriptionId]);
  });

  it("answers for more push subscription ids than a statement binds", async () => {
    const { accessToken } = await signIn();
    const ids = Array.from({ length: 150 }, (_, index) => `push-${index}`);

    const [got, set] = await jmap(accessToken, [
      ["PushSubscription/get", { ids }, "g"],
      [
        "PushSubscription/set",
        {
          update: Object.fromEntries(ids.map((id) => [id, { types: null }])),
          destroy: ids,
        },
        "s",
      ],
    ]);

    expect(args(got)).toMatchObject({ list: [], notFound: ids });

    const answer = z
      .object({
        notUpdated: z.record(z.string(), setError),
        notDestroyed: z.record(z.string(), setError),
      })
      .parse(args(set));

    expect(Object.keys(answer.notUpdated)).toEqual(ids);
    expect(Object.keys(answer.notDestroyed)).toEqual(ids);
  });

  it("refuses a push subscription to a host that isn't public", async () => {
    const { accessToken } = await signIn();

    const [created] = await jmap(accessToken, [
      [
        "PushSubscription/set",
        {
          create: {
            internal: {
              deviceClientId: "internal-1",
              url: "https://10.0.0.1/hook",
            },
            local: {
              deviceClientId: "local-1",
              url: "https://localhost/hook",
            },
          },
        },
        "p",
      ],
    ]);

    expect(result(created, setResult).notCreated).toMatchObject({
      internal: { type: "invalidProperties" },
      local: { type: "invalidProperties" },
    });
  });

  it("streams state changes over EventSource", async () => {
    const { accessToken, accountId } = await signIn();
    await mailbox(accountId).seedMailbox(
      [],
      [
        {
          id: "msg_stream_1",
          conversationId: "conv_stream",
          direction: "incoming",
          fromJson: [{ address: "ada@example.net", name: null }],
          toJson: [{ address: "jay@example.test", name: null }],
          subject: "Stream",
          bodyText: "Hi",
          timelineAt: new Date(),
          transportState: "received",
        },
      ]
    );

    const stream = await worker.fetch(
      new Request(
        `${origin}/jmap/eventsource?types=*&closeafter=state&ping=0`,
        { headers: { authorization: `Bearer ${accessToken}` } }
      )
    );

    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const [stateChange] = await jmap(accessToken, [
      [
        "Email/set",
        { accountId, update: { msg_stream_1: { "keywords/$seen": true } } },
        "s",
      ],
    ]);

    const { newState } = result(stateChange, setResult);

    // closeafter=state ends the stream after the first change, so its text is complete.
    const text = await stream.text();

    const data = jsonValue.parse(
      JSON.parse(
        required(
          /event: state\ndata: (.+)\n/u.exec(text)?.[1],
          "the stream sent a state event"
        )
      )
    );

    expect(data).toEqual({
      "@type": "StateChange",
      changed: { [accountId]: expect.objectContaining({ Email: newState }) },
    });
  });
});
