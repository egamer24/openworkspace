import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { mcpAccessToken } from "@open-workspace/core/testing";
import { MAX_CUSTOM_FOLDER_COUNT } from "@open-workspace/email/shared/mail.ts";
import { z } from "zod";

import type { JsonObject } from "./json.ts";
import { bootstrapAdmin, firstMailboxId } from "./mail-flow-helpers.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/**
 * A mail line of `import backup` asks what mail's own routes would ask:
 * an app signed in for the workspace's administration alone plants no
 * mail, rules or blocked senders through a crafted backup. And a backed-up
 * person is who core's restore takes them for.
 */

const origin = "http://example.test";
const address = "ana@example.test";
let cookie = "";
let mailboxId = "";

const answer = z.object({
  status: z.enum(["restored", "exists", "skipped"]),
  reason: z.string().optional(),
});

/**
 * Sends one line and its object to mail's restore, as `import backup` does.
 * The line's object is named for its content's hash, which core checks.
 */
async function restoreLine(
  auth: { cookie: string } | { token: string },
  folder: string,
  line: JsonObject,
  object: string
) {
  const extension = String(line.object).split(".").at(-1);
  const sha256 = new Bun.CryptoHasher("sha256").update(object).digest("hex");
  const named = { ...line, object: `${sha256}.${extension}` };

  const response = await worker.fetch(
    new Request(
      `${origin}/api/admin/backups/restore/email?folder=${encodeURIComponent(folder)}`,
      {
        method: "POST",
        headers:
          "cookie" in auth
            ? { cookie: auth.cookie, origin }
            : { authorization: `Bearer ${auth.token}` },
        body: `${JSON.stringify(named)}\n${object}`,
      }
    )
  );

  expect(response.status).toBe(200);

  return answer.parse(await response.json());
}

const message = [
  "From: Mallory <mallory@elsewhere.example>",
  `To: ${address}`,
  "Subject: Planted",
  "Date: Tue, 03 Mar 2026 10:00:00 +0000",
  "Message-ID: <planted@elsewhere.example>",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Reset your password here.",
  "",
].join("\r\n");

const messageLine = {
  id: "eml_planted",
  object: "planted.eml",
  placement: "inbox",
  folder: null,
  readers: [],
  thread: "cnv_planted",
  direction: "incoming",
  transport: {
    transportState: "received",
    transportError: null,
    deliveryStatusJson: [],
  },
  received_at: "2026-03-03T10:00:00.000Z",
  subject: "Planted",
};

const settings = {
  folders: [{ id: "fld_planted", name: "Planted", sortOrder: 0 }],
  systemFolderOrder: [],
  rules: [
    {
      id: "rul_planted",
      position: 0,
      name: "Forward nothing, hide everything",
      enabled: true,
      match: "all",
      conditionsJson: [{ type: "from", op: "contains", value: "bank" }],
      actionsJson: [{ type: "trash" }],
      stopProcessing: true,
      updatedAt: "2026-03-03T10:00:00.000Z",
    },
  ],
  autoReply: null,
  autoReplyLog: [],
  ai: null,
  senders: [],
  signature: null,
  notifications: [],
};

const workspace = {
  blockedSenders: [
    { pattern: "security.example", createdAt: "2026-03-03T10:00:00.000Z" },
  ],
  signatures: [],
};

const count = async (sql: string) =>
  z.object({ n: z.number() }).parse((await hooks.mailboxSql(mailboxId, sql))[0])
    .n;

beforeAll(async () => {
  cookie = await bootstrapAdmin(address, "Ana Moss");
  mailboxId = await firstMailboxId(cookie);
});

describe("restoring mail lines", () => {
  it("needs the scopes mail's own routes would ask for", async () => {
    const { accessToken } = await mcpAccessToken(cookie, {
      scope: "admin.workspace admin.people admin.teams",
    });

    const token = { token: accessToken };

    expect(await restoreLine(token, address, messageLine, message)).toEqual({
      status: "skipped",
      reason: "this sign-in lacks admin.import_mail",
    });
    expect(
      await restoreLine(
        token,
        address,
        { kind: "settings", object: "settings.json" },
        JSON.stringify(settings)
      )
    ).toEqual({
      status: "skipped",
      reason: "this sign-in lacks admin.import_mail, mail.organize",
    });
    expect(
      await restoreLine(
        token,
        "workspace",
        { kind: "workspace", object: "workspace.json" },
        JSON.stringify(workspace)
      )
    ).toEqual({
      status: "skipped",
      reason: "this sign-in lacks admin.blocked_senders",
    });

    expect(await count("SELECT count(*) AS n FROM emails")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM mail_rules")).toBe(0);
    expect(
      await env.DB.prepare("SELECT pattern FROM blocked_senders").all()
    ).toMatchObject({ results: [] });

    // An administrator's session holds them all.
    expect(
      await restoreLine(
        { cookie },
        address,
        {
          ...messageLine,
          readers: [
            { id: "old-admin-id", address },
            { id: "departed", address: null },
          ],
        },
        message
      )
    ).toMatchObject({ status: "restored" });

    const admin = z
      .object({ user_id: z.string() })
      .parse(
        await env.DB.prepare(
          "SELECT id AS user_id FROM users WHERE role = 'admin'"
        ).first()
      );

    expect(
      await hooks.mailboxSql(mailboxId, "SELECT user_id FROM email_read_states")
    ).toEqual([admin]);
    expect(
      await restoreLine(
        { cookie },
        address,
        { kind: "settings", object: "settings.json" },
        JSON.stringify(settings)
      )
    ).toMatchObject({ status: "restored" });
    expect(await count("SELECT count(*) AS n FROM emails")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM mail_rules")).toBe(1);
  });

  it("joins restored messages to the archived local thread when a duplicate arrives between them", async () => {
    const mime = (name: string) =>
      message.replace("planted@elsewhere.example", `${name}@overlap.example`);

    const restore = (name: string) =>
      restoreLine(
        { cookie },
        address,
        { ...messageLine, id: `snapshot-${name}`, thread: "snapshot-overlap" },
        mime(name)
      );

    const response = await worker.fetch(
      new Request(
        `${origin}/api/mail/import/mailboxes/${mailboxId}/messages?sourceId=imap-root&thread=imap-thread&placement=archive`,
        {
          method: "POST",
          headers: { cookie, origin, "content-type": "message/rfc822" },
          body: mime("root"),
        }
      )
    );

    expect(response.status).toBe(201);

    const local = z
      .object({ conversationId: z.string() })
      .parse(await response.json());

    const box = mailbox(mailboxId);

    const conversationOf = async (name: string) =>
      required(
        await box.getEmailByMessageId(`<${name}@overlap.example>`),
        "imported message"
      ).conversationId;

    // None of these messages has In-Reply-To or References.
    expect(await restore("early")).toEqual({ status: "restored" });
    const provisional = await conversationOf("early");
    expect(provisional).not.toBe(local.conversationId);
    expect(await restore("root")).toEqual({ status: "exists" });
    expect(await conversationOf("early")).toBe(local.conversationId);
    expect(await restore("late")).toEqual({ status: "restored" });
    expect(await conversationOf("late")).toBe(local.conversationId);
    expect(await restore("late")).toEqual({ status: "exists" });
    expect(
      await hooks.mailboxSql(
        mailboxId,
        "SELECT id, mailbox_state FROM conversations WHERE id IN (?, ?)",
        local.conversationId,
        provisional
      )
    ).toEqual([{ id: local.conversationId, mailbox_state: "archive" }]);
  });

  it("reports a full mailbox and retries rules in order once their folder fits", async () => {
    const restore = (
      folders: typeof settings.folders,
      rules: typeof settings.rules
    ) =>
      restoreLine(
        { cookie },
        address,
        { kind: "settings", object: "settings.json" },
        JSON.stringify({ ...settings, folders, rules })
      );

    const full = Array.from(
      { length: MAX_CUSTOM_FOLDER_COUNT - 1 },
      (_, i) => ({
        id: `source-${i}`,
        name: `Folder ${i}`,
        sortOrder: i,
      })
    );

    expect(await restore([...settings.folders, ...full], [])).toEqual({
      status: "restored",
    });

    const folder = { id: "source-receipts", name: "Receipts", sortOrder: 1 };
    const template = required(settings.rules[0], "snapshot contains a rule");

    const rules = [
      {
        ...template,
        id: "receipt-rule",
        actionsJson: [{ type: "moveToFolder", folderId: folder.id }],
      },
      { ...template, id: "later-rule", actionsJson: [{ type: "markRead" }] },
    ];

    const mime = message.replace(
      "planted@elsewhere.example",
      "receipt@elsewhere.example"
    );

    const receipt = () =>
      restoreLine(
        { cookie },
        address,
        {
          ...messageLine,
          id: "receipt",
          thread: "receipt-thread",
          folder: folder.name,
        },
        mime
      );

    expect(await receipt()).toEqual({
      status: "skipped",
      reason: "folders limit",
    });
    const box = mailbox(mailboxId);
    expect(
      await box.getEmailByMessageId("<receipt@elsewhere.example>")
    ).toBeNull();

    expect(await restore([folder], rules)).toEqual({
      status: "skipped",
      reason: "folders limit",
    });

    const restoredRules = async () =>
      (await box.listRules()).filter((rule) =>
        rules.some(({ id }) => id === rule.id)
      );

    expect(await restoredRules()).toEqual([]);

    const free = (await box.backupSettings()).folders.find(
      ({ name }) => name === "Folder 0"
    );

    await box.deleteFolder(required(free, "Folder 0 was restored").id);
    expect(await receipt()).toEqual({ status: "restored" });
    expect(await receipt()).toEqual({ status: "exists" });
    expect(
      await hooks.mailboxSql(
        mailboxId,
        "SELECT f.name FROM emails e JOIN conversations c ON c.id = e.conversation_id JOIN folders f ON f.id = c.folder_id WHERE e.message_id_header = ?",
        "<receipt@elsewhere.example>"
      )
    ).toEqual([{ name: "Receipts" }]);
    expect(await restore([folder], rules)).toEqual({ status: "restored" });
    expect(await restoredRules()).toMatchObject([
      { id: "receipt-rule", folderDeleted: false },
      { id: "later-rule" },
    ]);
    expect(await restore([folder], rules)).toEqual({ status: "exists" });
  });
});

describe("restoring someone's signature", () => {
  it("gives it to whom core's restore takes the person for", async () => {
    // Ana is here under her own id; her backed-up primary address is now
    // Ben's (it was given to him after she changed hers).
    const ana = z
      .object({ id: z.string() })
      .parse(await env.DB.prepare("SELECT id FROM users").first()).id;

    const invited = await worker.fetch(
      new Request(`${origin}/api/admin/invitations`, {
        method: "POST",
        headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ name: "Ben Ash", email: "ben@example.test" }),
      })
    );

    expect(invited.status).toBe(201);
    await invited.json();

    expect(
      await restoreLine(
        { cookie },
        "workspace",
        { kind: "workspace", object: "workspace.json" },
        JSON.stringify({
          blockedSenders: [],
          signatures: [
            {
              user: { id: ana, address: "ben@example.test" },
              html: "<p>Ana</p>",
              text: "Ana",
              images: [],
              useOnNew: true,
              useOnReply: true,
            },
          ],
        })
      )
    ).toMatchObject({ status: "restored" });

    // Core keeps the person who is still here by id: Ana, not Ben.
    expect(
      await env.DB.prepare("SELECT user_id AS userId FROM signatures").all()
    ).toMatchObject({ results: [{ userId: ana }] });
  });
});
