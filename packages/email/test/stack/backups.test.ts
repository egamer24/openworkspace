import { beforeAll, describe, expect, it } from "bun:test";
import {
  cpSync,
  readdirSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { hashToken } from "@open-workspace/core/module";
import { required } from "@open-workspace/core/shared";
import {
  mcpAccessToken,
  temporaryDirectory,
} from "@open-workspace/core/testing";
import { BACKUP_SCOPES } from "@open-workspace/create/import/backup-source.ts";
import { main } from "@open-workspace/create/import/cli.ts";
import PostalMime from "postal-mime";
import { z } from "zod";

import { fakeEmailRouting } from "./fake-email-routing.ts";
import { readJson } from "./json.ts";
import { bootstrapAdmin, drainInbound } from "./mail-flow-helpers.ts";
import { env, hooks, mailbox, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/**
 * Backups end to end: the hourly cron writes core's data and every
 * mailbox to BACKUP_STORAGE, the next snapshot stores only new mail, and
 * `import backup` puts back a deleted team, its address and its mail, and
 * a person, branding and a webhook.
 */

const origin = "http://example.test";
const orphan = `backups/objects/${"0".repeat(64)}.eml`;
const oldSnapshot = "2025-01-06T041700.000Z";
const webhookSecret = "whsec_backup_test_secret_value";
let cookie = "";
let adaId = "";
let bobId = "";
let teamId = "";
let kilnId = "";

const idRow = z.object({ id: z.string() });

/** An admin or mail request with a JSON body, already serialized; its JSON answer. */
async function call(path: string, method: string, body?: string) {
  const response = await worker.fetch(
    new Request(`${origin}${path}`, {
      method,
      headers: { cookie, origin, "content-type": "application/json" },
      body,
    })
  );

  expect(response.status, path).toBeLessThan(300);

  return z.looseObject({}).parse(await response.json());
}

function raw(id: string, subject: string, inReplyTo?: string) {
  return [
    "From: Rosa Quill <rosa@fernhollow.example>",
    "To: kiln@example.test",
    `Subject: ${subject}`,
    "Date: Tue, 03 Mar 2026 10:00:00 +0000",
    `Message-ID: <${id}@fernhollow.example>`,
    ...(inReplyTo ? [`In-Reply-To: <${inReplyTo}@fernhollow.example>`] : []),
    "Content-Type: text/plain; charset=utf-8",
    "",
    `Body of ${id}.`,
    "",
  ].join("\r\n");
}

async function importMessage(
  id: string,
  subject: string,
  options: Record<string, string>,
  inReplyTo?: string
) {
  const url = new URL(`${origin}/api/mail/import/mailboxes/${kilnId}/messages`);

  url.search = new URLSearchParams({ sourceId: id, ...options }).toString();

  const response = await worker.fetch(
    new Request(url, {
      method: "POST",
      headers: { cookie, "content-type": "message/rfc822" },
      body: raw(id, subject, inReplyTo),
    })
  );

  expect(response.status).toBe(201);

  return z.object({ conversationId: z.string() }).parse(await response.json());
}

/** Each message of a mailbox with its place, folder and read state, in subject order. */
function messages(mailboxId: string) {
  return hooks.mailboxSql(
    mailboxId,
    `SELECT e.subject, e.direction, c.mailbox_state, f.name AS folder,
       (SELECT json_group_array(r.user_id ORDER BY r.user_id) FROM email_read_states r WHERE r.email_id = e.id) AS readers,
       (SELECT count(*) FROM emails o WHERE o.conversation_id = e.conversation_id) AS thread_size
     FROM emails e JOIN conversations c ON c.id = e.conversation_id
     LEFT JOIN folders f ON f.id = c.folder_id
     ORDER BY e.subject`
  );
}

const statusBody = z.object({
  enabled: z.boolean(),
  latest: z
    .object({
      id: z.string(),
      status: z.enum(["running", "completed"]),
      itemCount: z.number(),
      newObjectCount: z.number(),
      errors: z.array(z.string()),
    })
    .nullable(),
});

async function backupStatus() {
  return readJson(
    await worker.fetch(
      new Request(`${origin}/api/admin/backups`, { headers: { cookie } })
    ),
    statusBody
  );
}

async function keys(prefix: string) {
  return (await env.BACKUP_STORAGE.list({ prefix })).objects.map(
    (object) => object.key
  );
}

/** Copies every object of the backup bucket under `dir`, as rclone would. */
async function downloadBucket(dir: string) {
  for (const key of await keys("backups/")) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a handful of small objects
    const body = required(await env.BACKUP_STORAGE.get(key), key);
    const path = join(dir, key);
    mkdirSync(dirname(path), { recursive: true });
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    writeFileSync(path, await body.bytes());
  }
}

beforeAll(async () => {
  cookie = await bootstrapAdmin("ada@example.test", "Ada Moss");
  adaId = idRow.parse(await env.DB.prepare("SELECT id FROM users").first()).id;

  await call(
    "/api/admin/invitations",
    "POST",
    JSON.stringify({
      name: "Bob Reed",
      email: "bob@example.test",
    })
  );
  bobId = idRow.parse(
    await env.DB.prepare("SELECT id FROM users WHERE name = 'Bob Reed'").first()
  ).id;

  const team = await call(
    "/api/admin/teams",
    "POST",
    JSON.stringify({
      name: "Kiln",
      slug: "kiln",
      description: null,
      members: [{ userId: adaId, permissions: ["send_mail"] }],
    })
  );

  teamId = idRow.parse(
    await env.DB.prepare("SELECT id FROM teams WHERE slug = 'kiln'").first()
  ).id;
  expect(team.ok).toBe(true);

  kilnId = z.object({ mailboxId: z.string() }).parse(
    await call(
      "/api/admin/mailboxes",
      "POST",
      JSON.stringify({
        address: "kiln@example.test",
        displayName: "Kiln",
        ownerUserId: null,
        teamId,
        catchAll: true,
      })
    )
  ).mailboxId;

  // An alias of kiln@, and a forward (inserted: no Email Routing here).
  await call(
    "/api/admin/mailboxes",
    "POST",
    JSON.stringify({
      address: "glaze@example.test",
      displayName: "Glaze",
      ownerUserId: null,
      teamId,
      delivery: "alias",
      aliasOf: kilnId,
    })
  );
  await env.DB.prepare(
    `INSERT INTO mailboxes (id, local_part, domain, display_name, team_id, delivery, forward_to, created_by_user_id)
     VALUES ('mbx_backup_fwd', 'orders', 'example.test', 'Orders', ?, 'forward', '["orders@fernhollow.example"]', ?)`
  )
    .bind(teamId, adaId)
    .run();

  await importMessage("m1", "Kiln schedule", {
    placement: "inbox",
    folder: "Clients",
    seen: "1",
    thread: "t1",
  });
  await importMessage(
    "m2",
    "Re: Kiln schedule",
    { placement: "inbox", folder: "Clients", thread: "t1" },
    "m1"
  );
  // Bob joined after Ada read the first message; the next read belongs to both.
  await env.DB.prepare(
    "INSERT INTO team_members (team_id, user_id) VALUES (?, ?)"
  )
    .bind(teamId, bobId)
    .run();

  const receipt = await importMessage("m3", "Your receipt", {
    placement: "inbox",
    folder: "Clients",
    seen: "1",
  });

  await call(
    `/api/mail/conversations/bulk?mailboxId=${kilnId}`,
    "PATCH",
    JSON.stringify({
      type: "update",
      conversationIds: [receipt.conversationId],
      sourceFolderId: "inbox",
      update: { mailboxState: "archive" },
    })
  );
  await importMessage("m4", "You won a tractor", { placement: "spam" });
  await importMessage("m5", "Old newsletter", { placement: "trash" });
  // A workspace list copy has local delivery metadata but no List-* headers in its MIME.
  await hooks.mailboxSql(
    kilnId,
    "UPDATE emails SET list_id = ?, list_post_address = ? WHERE message_id_header = ?",
    "potters.example.test",
    "potters@example.test",
    "<m5@fernhollow.example>"
  );

  // Sent mail has no stored MIME; the backup writes it from its fields.
  const sent = await call(
    "/api/mail/messages",
    "POST",
    JSON.stringify({
      requestId: crypto.randomUUID(),
      mailboxId: kilnId,
      to: ["rosa@fernhollow.example"],
      subject: "Glaze order – Grüße",
      bodyText: "Two kilos of celadon, please.",
    })
  );

  const { messageId } = z.object({ messageId: z.string() }).parse(sent);
  await call(
    `/api/mail/messages/${messageId}/read?mailboxId=${kilnId}`,
    "PATCH",
    JSON.stringify({ isRead: true })
  );

  await call(
    "/api/admin/branding/name",
    "PUT",
    JSON.stringify({ name: "Fern Hollow" })
  );
  await env.DB.prepare(
    `INSERT INTO webhook_endpoints (id, name, url, events, signing_secret, created_by_user_id)
     VALUES ('whk_backup', 'Orders', 'https://hooks.fernhollow.example/in', '["user.joined"]', ?, ?)`
  )
    .bind(webhookSecret, adaId)
    .run();

  await env.DB.prepare(
    `INSERT INTO oidc_clients (id, name, client_type, redirect_uris, allowed_scopes, secret_hash, created_by_user_id)
     VALUES ('cli_reports', 'Reports', 'confidential', '["https://reports.example.org/callback"]', '["openid"]', 'test-hash', ?)`
  )
    .bind(adaId)
    .run();

  // An object no snapshot names, and a snapshot older than retention.
  await env.BACKUP_STORAGE.put(orphan, "stray");
  await env.BACKUP_STORAGE.put(`backups/${oldSnapshot}/core.json`, "{}");
  await env.DB.prepare(
    `INSERT INTO backup_runs (id, status, started_at, finished_at, swept)
     VALUES (?, 'completed', 1736137020000, 1736137080000, 1)`
  )
    .bind(oldSnapshot)
    .run();
});

describe("backups", () => {
  it("snapshots the workspace and every mailbox on the hourly cron, without secrets", async () => {
    await hooks.scheduled({ scheduledTime: Date.now() });

    const status = await backupStatus();
    expect(status).toMatchObject({
      enabled: true,
      latest: { status: "completed", errors: [] },
    });
    const { id } = required(status.latest, "a snapshot ran");

    const files = await keys(`backups/${id}/email/kiln@example.test/`);
    expect(files.length).toBeGreaterThan(0);

    const lines = (
      await Promise.all(
        files.map(async (key) =>
          required(await env.BACKUP_STORAGE.get(key), key).text()
        )
      )
    )
      .join("")
      .trim()
      .split("\n")
      .map((line) => z.looseObject({}).parse(JSON.parse(line)))
      // Message lines; the settings line (the Clients folder) is
      // backup-settings.test.ts's.
      .filter((line) => !("kind" in line))
      .map((line) =>
        z
          .looseObject({
            subject: z.string(),
            placement: z.string(),
            object: z.string(),
          })
          .parse(line)
      );

    expect(
      lines.map((line) => `${line.subject}: ${line.placement}`).toSorted()
    ).toEqual([
      "Glaze order – Grüße: sent",
      "Kiln schedule: inbox",
      "Old newsletter: trash",
      "Re: Kiln schedule: inbox",
      "You won a tractor: spam",
      "Your receipt: archive",
    ]);

    const objects = await Promise.all(
      lines.map((line) =>
        env.BACKUP_STORAGE.head(`backups/objects/${line.object}`)
      )
    );

    expect(objects).not.toContain(null);

    // The mailbox keeps each message's hash, so the next snapshot reads none again.
    expect(
      await hooks.mailboxSql(
        kilnId,
        "SELECT count(*) AS missing FROM emails WHERE backup_sha256 IS NULL"
      )
    ).toEqual([{ missing: 0 }]);

    const core = await required(
      await env.BACKUP_STORAGE.get(`backups/${id}/core.json`),
      "core.json"
    ).text();

    for (const text of [
      "bob@example.test",
      "kiln@example.test",
      "Fern Hollow",
      "hooks.fernhollow.example",
    ]) {
      expect(core).toContain(text);
    }

    // Session ids, token hashes, signing secrets and passkeys are never exported.
    const secrets = await env.DB.prepare(
      "SELECT id AS value FROM sessions UNION ALL SELECT token_hash FROM sessions"
    ).all<{ value: string }>();

    expect(secrets.results.length).toBeGreaterThan(0);

    for (const { value } of [...secrets.results, { value: webhookSecret }]) {
      expect(core).not.toContain(value);
    }

    expect(core).not.toMatch(/hash|secret|token|passkey|public_?key/iu);

    // Retention dropped the old snapshot, and the weekly sweep the stray object.
    expect(await keys(`backups/${oldSnapshot}/`)).toEqual([]);
    expect(await env.BACKUP_STORAGE.head(orphan)).toBeNull();
    expect(await keys("backups/sweep/")).toEqual([]);

    // Written last: only a snapshot with it is whole.
    expect(
      await env.BACKUP_STORAGE.head(`backups/${id}/complete.json`)
    ).not.toBeNull();

    // The next tick finds today's snapshot done.
    await hooks.scheduled({ scheduledTime: Date.now() });
    expect((await backupStatus()).latest?.id).toBe(id);
  });

  it("reads and stores only new mail in the next snapshot", async () => {
    // The visible To header names kiln@; only the SMTP envelope names the alias.
    const { rejection } = await hooks.email({
      from: "rosa@fernhollow.example",
      to: "glaze@example.test",
      raw: raw("m6", "Firing log"),
    });

    expect(rejection).toBeUndefined();
    await drainInbound(kilnId);

    // A known message is listed from the mailbox's rows: its raw message is not read again.
    const [known] = await hooks.mailboxSql<{ raw_mime_r2_key: string }>(
      kilnId,
      "SELECT raw_mime_r2_key FROM emails WHERE subject = 'Kiln schedule'"
    );

    await env.MAIL_STORAGE.delete(required(known, "m1").raw_mime_r2_key);

    const run = await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );

    expect(run.status).toBe(202);
    await run.json();
    // Run now works for a while; the cron finishes what is left.
    await hooks.scheduled({ scheduledTime: Date.now() });

    expect((await backupStatus()).latest).toMatchObject({
      status: "completed",
      // Seven messages and kiln@'s settings line.
      itemCount: 8,
      newObjectCount: 1,
      errors: [],
    });
  });

  it("fails a run stuck for a day and a half, so the next one can start", async () => {
    const stuck = "2026-01-01T000000.000Z";

    await env.BACKUP_STORAGE.put(`backups/${stuck}/core.json`, "{}");
    await env.DB.prepare(
      `INSERT INTO backup_runs (id, status, module, started_at)
       VALUES (?, 'running', 'email', ?)`
    )
      .bind(stuck, Date.now() - 37 * 60 * 60 * 1000)
      .run();

    await hooks.scheduled({ scheduledTime: Date.now() });

    const run = await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );

    expect(run.status).toBe(202);
    await run.json();
    await hooks.scheduled({ scheduledTime: Date.now() });

    expect((await backupStatus()).latest).toMatchObject({
      status: "completed",
    });
    // The failed snapshot went the way of an expired one.
    expect(await keys(`backups/${stuck}/`)).toEqual([]);
    expect(
      await env.DB.prepare("SELECT id FROM backup_runs WHERE id = ?")
        .bind(stuck)
        .first()
    ).toBeNull();
  });

  it("restores a deleted team, its address and mail, a person, branding and a webhook", async () => {
    const routing = fakeEmailRouting();
    const before = await messages(kilnId);
    const dir = temporaryDirectory("ow-backup-");
    await downloadBucket(dir);
    const { id } = required((await backupStatus()).latest, "a snapshot");

    // What a bad day takes: the team, its address and mail, a person, the name, a webhook.
    await call(`/api/admin/mailboxes/${kilnId}`, "DELETE");
    await call("/api/admin/mailboxes/mbx_backup_fwd", "DELETE");
    await call("/api/admin/branding/name", "PUT", JSON.stringify({ name: "" }));

    for (const statement of [
      ["DELETE FROM teams WHERE id = ?", teamId],
      ["DELETE FROM access_links WHERE user_id = ?", bobId],
      ["DELETE FROM mailboxes WHERE owner_user_id = ?", bobId],
      ["DELETE FROM users WHERE id = ?", bobId],
      ["DELETE FROM webhook_endpoints WHERE id = ?", "whk_backup"],
      ["DELETE FROM oidc_clients WHERE id = ?", "cli_reports"],
    ] as const) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- in order, for the foreign keys
      await env.DB.prepare(statement[0]).bind(statement[1]).run();
    }

    const { accessToken } = await mcpAccessToken(cookie, {
      // What `import backup` asks for.
      scope: BACKUP_SCOPES.join(" "),
    });

    const restore = async (stateDir: string) => {
      const log: string[] = [];

      const code = await main(
        [
          "backup",
          join(dir, "backups", id),
          "--workspace",
          origin,
          "--token",
          accessToken,
          "--state-dir",
          join(dir, stateDir),
        ],
        {
          fetch: (input: string, init?: RequestInit) =>
            worker.fetch(new Request(input, init)),
          credentialsPath: null,
          log: (line) => log.push(line),
          progress: () => {},
        }
      );

      expect(code, log.join("\n")).toBe(0);

      return log.join("\n");
    };

    const log = await restore("state");
    // The person's primary address comes back with them, not among these.
    expect(log).toContain("people 1, teams 1, addresses 3");
    expect(log).toContain(
      'OIDC app "Reports" is disabled. Rotate its client secret'
    );
    expect(
      await env.DB.prepare(
        "SELECT enabled, secret_hash FROM oidc_clients WHERE id = 'cli_reports'"
      ).first()
    ).toEqual({ enabled: 0, secret_hash: null });
    // Seven messages; the settings line finds the Clients folder there or
    // makes it, whichever of it and the first message in Clients runs first.
    expect(log).toMatch(
      /Lines: 8 — (7 restored, 1 already there|8 restored) \(/u
    );

    const restoredId = idRow.parse(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE local_part = 'kiln' AND team_id = ?"
      )
        .bind(teamId)
        .first()
    ).id;

    expect(before).toContainEqual(
      expect.objectContaining({
        subject: "Your receipt",
        mailbox_state: "archive",
        folder: "Clients",
      })
    );
    expect(await messages(restoredId)).toEqual(before);
    expect(
      await mailbox(restoredId).getEmailByMessageId("<m6@fernhollow.example>")
    ).toMatchObject({ envelopeTo: "glaze@example.test" });

    const newsletter = required(
      await mailbox(restoredId).getEmailByMessageId("<m5@fernhollow.example>"),
      "the restored list copy"
    );

    expect(
      await call(
        `/api/mail/conversations/${newsletter.conversationId}?mailboxId=${restoredId}`,
        "GET"
      )
    ).toMatchObject({
      messages: [
        {
          replyPlan: {
            defaultMode: "reply_list",
            actions: expect.arrayContaining([
              expect.objectContaining({
                mode: "reply_list",
                to: ["potters@example.test"],
              }),
            ]),
          },
        },
      ],
    });

    // Delivery comes back: the catch-all, the alias of the new kiln@, the forward.
    expect(
      await env.DB.prepare(
        `SELECT local_part, delivery, alias_of, forward_to, catch_all FROM mailboxes
         WHERE team_id = ? ORDER BY local_part`
      )
        .bind(teamId)
        .all()
    ).toMatchObject({
      results: [
        { local_part: "glaze", delivery: "alias", alias_of: restoredId },
        { local_part: "kiln", delivery: "inbox", catch_all: 1 },
        {
          local_part: "orders",
          delivery: "forward",
          forward_to: '["orders@fernhollow.example"]',
        },
      ],
    });
    // The restored forward's destination goes to Email Routing, as on save.
    expect([...routing.verified.keys()]).toEqual(["orders@fernhollow.example"]);
    expect(
      await env.DB.prepare(
        `SELECT u.status, m.local_part, m.is_primary FROM users u
         JOIN mailboxes m ON m.owner_user_id = u.id WHERE u.id = ?`
      )
        .bind(bobId)
        .all()
    ).toMatchObject({
      results: [{ status: "invited", local_part: "bob", is_primary: 1 }],
    });
    expect(
      (
        await env.DB.prepare(
          "SELECT user_id FROM team_members WHERE team_id = ?"
        )
          .bind(teamId)
          .all<{ user_id: string }>()
      ).results
        .map((row) => row.user_id)
        .sort()
    ).toEqual([adaId, bobId].sort());

    // A restored webhook is off, with a secret of its own.
    const webhook = await env.DB.prepare(
      "SELECT enabled, signing_secret FROM webhook_endpoints WHERE id = 'whk_backup'"
    ).first<{ enabled: number; signing_secret: string }>();

    expect(webhook?.enabled).toBe(0);
    expect(webhook?.signing_secret).not.toBe(webhookSecret);
    expect(
      await env.DB.prepare(
        "SELECT value FROM settings WHERE key = 'workspace_name'"
      ).first()
    ).toEqual({ value: "Fern Hollow" });

    // Again: everything is there already.
    const again = await restore("state");
    expect(again).toContain("people 0, teams 0, addresses 0");
    expect(again).not.toContain('OIDC app "Reports"');
    expect(again).toContain("0 restored, 8 already there");
  });

  it("restores into a mailbox that still has part of the mail", async () => {
    const kiln = idRow.parse(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE local_part = 'kiln' AND team_id = ?"
      )
        .bind(teamId)
        .first()
    ).id;

    // Both snapshots are restored through the same local directory.
    const dir = temporaryDirectory("ow-backup-");
    const current = join(dir, "backups", "current");

    const { accessToken } = await mcpAccessToken(cookie, {
      scope: BACKUP_SCOPES.join(" "),
    });

    // A missing module directory must be caught before the first workspace write.
    const snapshot = required(
      (await backupStatus()).latest,
      "completed snapshot"
    );

    await downloadBucket(dir);
    const copy = join(dir, "backups", snapshot.id);
    const missing = join(dir, "missing-email");
    renameSync(join(copy, "email"), missing);
    const logs: string[] = [];
    let contacts = 0;

    const checkCopy = (flags: string[]) =>
      main(
        [
          "backup",
          copy,
          "--workspace",
          origin,
          "--token",
          accessToken,
          ...flags,
        ],
        {
          log: (line) => logs.push(line),
          fetch: () => {
            contacts++;
            throw new Error("Unexpected workspace request");
          },
        }
      );

    expect(await checkCopy([])).toBe(1);
    expect(await checkCopy(["--dry-run", "--partial"])).toBe(1);
    expect(logs.join("\n")).toContain("0 index records, expected");
    expect(contacts).toBe(0);
    renameSync(missing, join(copy, "email"));

    const corePath = join(copy, "core.json");
    const coreBytes = await Bun.file(corePath).text();
    writeFileSync(corePath, JSON.stringify({ version: 4 }));
    expect(await checkCopy(["--dry-run"])).toBe(1);
    expect(contacts).toBe(0);
    writeFileSync(corePath, coreBytes);
    expect(await checkCopy(["--dry-run"])).toBe(0);

    // The manifest count still matches when only the mail objects are missing.
    const objects = join(dir, "backups", "objects");
    renameSync(objects, missing);
    expect(await checkCopy([])).toBe(1);
    expect(await checkCopy(["--dry-run"])).toBe(1);
    expect(logs.join("\n")).toContain("missing object");
    expect(contacts).toBe(0);
    renameSync(missing, objects);

    // All lines are present, but the address their mail belongs to is missing.
    const mailboxDir = join(copy, "email", "kiln@example.test");
    const unknownDir = join(copy, "email", "unknown@example.test");
    renameSync(mailboxDir, unknownDir);

    const runCopy = (flags: string[] = []) =>
      main(
        [
          "backup",
          copy,
          "--workspace",
          origin,
          "--token",
          accessToken,
          "--state-dir",
          join(dir, "copy-state"),
          ...flags,
        ],
        {
          fetch: (input, init) => worker.fetch(new Request(input, init)),
          log: (line) => logs.push(line),
          progress: () => {},
        }
      );

    expect(await runCopy()).toBe(1);
    expect(logs.join(" ")).toContain("no mailbox unknown@example.test");
    renameSync(unknownDir, mailboxDir);
    expect(await runCopy()).toBe(0);

    // A bad checksum must be caught even when every object file is present.
    const eml = required(
      readdirSync(objects).find((name) => name.endsWith(".eml")),
      "mail object"
    );

    const damaged = join(objects, eml);
    renameSync(damaged, missing);
    writeFileSync(damaged, "incomplete download");
    expect(await checkCopy([])).toBe(1);
    expect(contacts).toBe(0);
    expect(await runCopy(["--partial"])).toBe(1);
    expect(logs.join("\n")).toContain(`damaged object ${eml}`);
    expect(logs.join("\n")).toContain("skipped (damaged): 1");
    renameSync(missing, damaged);
    expect(await runCopy()).toBe(0);

    const restoreCurrent = async (partial = false) => {
      const { id } = required((await backupStatus()).latest, "a snapshot");
      await downloadBucket(dir);
      cpSync(join(dir, "backups", id), current, { recursive: true });

      if (partial) {
        const early = join(current, "email", "a@example.test");
        mkdirSync(early, { recursive: true });
        writeFileSync(join(early, "000001.jsonl"), '\n{"object":');
      }

      const log: string[] = [];

      const code = await main(
        [
          "backup",
          current,
          ...(partial ? ["--partial"] : []),
          "--workspace",
          origin,
          "--token",
          accessToken,
          "--state-dir",
          join(dir, "state"),
        ],
        {
          fetch: (input, init) => worker.fetch(new Request(input, init)),
          credentialsPath: null,
          log: (line) => log.push(line),
          progress: () => {},
        }
      );

      expect(code, log.join("\n")).toBe(partial ? 1 : 0);

      return log.join("\n");
    };

    await restoreCurrent();

    await hooks.mailboxSql(
      kiln,
      "DELETE FROM emails WHERE subject = 'Re: Kiln schedule'"
    );
    expect(await restoreCurrent()).toContain("1 restored, 7 already there");

    // A message without a Message-ID: only its id in the mailbox says it is there.
    const imported = await worker.fetch(
      new Request(
        `${origin}/api/mail/import/mailboxes/${kiln}/messages?sourceId=m7&placement=inbox`,
        {
          method: "POST",
          headers: { cookie, "content-type": "message/rfc822" },
          body: [
            "From: Rosa Quill <rosa@fernhollow.example>",
            "To: kiln@example.test",
            "Subject: No id",
            "Date: Wed, 04 Mar 2026 10:00:00 +0000",
            "",
            "Sent by an old script.",
            "",
          ].join("\r\n"),
        }
      )
    );

    expect(imported.status).toBe(201);
    await imported.json();

    const run = await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );

    expect(run.status).toBe(202);
    await run.json();
    await hooks.scheduled({ scheduledTime: Date.now() });

    const before = await messages(kiln);

    // The reply is lost; its thread is still here.
    await hooks.mailboxSql(
      kiln,
      "DELETE FROM emails WHERE subject = 'Re: Kiln schedule'"
    );

    // The new snapshot restores the lost reply even at the old snapshot's path.
    const partialLog = await restoreCurrent(true);
    expect(partialLog).toContain("1 restored, 8 already there");
    expect(partialLog).toContain(
      "email/a@example.test/000001.jsonl:2: invalid backup line"
    );
    // Repair the incomplete local copy. This retry can reuse the accepted lines.
    unlinkSync(join(current, "email", "a@example.test", "000001.jsonl"));
    expect(await restoreCurrent()).toContain("9 done before");
    expect(await messages(kiln)).toEqual(before);
  });

  it("keeps the files sent mail only linked to", async () => {
    const kiln = idRow.parse(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE local_part = 'kiln' AND team_id = ?"
      )
        .bind(teamId)
        .first()
    ).id;

    const fileKey = `mailboxes/${kiln}/messages/msg_linked/attachments/att_linked`;
    const sentKey = `mailboxes/${kiln}/raw/msg_linked.eml`;
    const oldToken = `${kiln}.msg_linked.att_linked.original`;
    const oldUrl = `https://old.example.test/api/downloads/mail/${oldToken}`;
    const bytes = new Uint8Array(20 * 1024 * 1024);
    bytes.fill(1, 8 * 1024 * 1024);
    bytes[bytes.length - 1] = 2;
    await env.MAIL_STORAGE.put(fileKey, bytes);
    // As sent: the file is a download link.
    await env.MAIL_STORAGE.put(
      sentKey,
      [
        "From: kiln@example.test",
        "To: rosa@fernhollow.example",
        "Subject: Price list",
        'Content-Type: multipart/alternative; boundary="price"',
        "",
        "--price",
        "Content-Type: text/plain",
        "",
        `Download: ${oldUrl}`,
        "--price",
        "Content-Type: text/html",
        "",
        `<a href="${oldUrl}">prices.txt</a>`,
        "--price--",
        "",
      ].join("\r\n")
    );
    await mailbox(kiln).insertEmail({
      id: "msg_linked",
      conversationId: "conv_linked",
      direction: "outgoing",
      fromJson: [{ address: "kiln@example.test", name: "Kiln" }],
      toJson: [{ address: "rosa@fernhollow.example", name: null }],
      subject: "Price list",
      bodyText: `Download: ${oldUrl}`,
      timelineAt: new Date(),
      transportState: "unconfirmed",
      messageIdHeader: "<linked@example.test>",
      rawMimeR2Key: sentKey,
      attachmentsJson: [
        {
          id: "att_linked",
          r2Key: fileKey,
          filename: "prices.txt",
          contentType: "text/plain",
          size: bytes.length,
          contentId: null,
          disposition: "attachment",
          delivery: "download_link",
          downloadTokenHash: await hashToken(oldToken),
          downloadExpiresAt: Date.now() + 60_000,
        },
      ],
    });

    for (const transportState of ["failed", "unconfirmed"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- seed both transport outcomes before the snapshot
      await mailbox(kiln).insertEmail({
        id: `msg_retry_${transportState}`,
        conversationId: `conv_retry_${transportState}`,
        direction: "outgoing",
        fromJson: [{ address: "kiln@example.test", name: "Kiln" }],
        toJson: [{ address: "rosa@fernhollow.example", name: null }],
        subject: `Retry ${transportState}`,
        bodyText: "Original attempt.",
        timelineAt: new Date(),
        transportState,
        transportError: "Delivery interrupted",
      });
    }

    const run = await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );

    expect(run.status).toBe(202);
    await run.json();
    await hooks.scheduled({ scheduledTime: Date.now() });

    const [stored] = await hooks.mailboxRows(
      kiln,
      z.object({ backup_sha256: z.string() }),
      "SELECT backup_sha256 FROM emails WHERE id = 'msg_linked'"
    );

    const eml = required(
      await env.BACKUP_STORAGE.get(
        `backups/objects/${required(stored, "the message was backed up").backup_sha256}.eml`
      ),
      "the message's object"
    );

    expect(eml.size).toBeLessThan(1024);
    // A second snapshot must retain the same parts when it reuses the cached hash.
    await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );
    await hooks.scheduled({ scheduledTime: Date.now() });
    const latest = required((await backupStatus()).latest, "snapshot");
    expect(latest.errors).toEqual([]);
    const dir = temporaryDirectory("ow-backup-linked-");
    await downloadBucket(dir);
    await call(`/api/admin/mailboxes/${kiln}`, "DELETE");

    const { accessToken } = await mcpAccessToken(cookie, {
      scope: BACKUP_SCOPES.join(" "),
    });

    const log: string[] = [];

    const code = await main(
      [
        "backup",
        join(dir, "backups", latest.id),
        "--workspace",
        origin,
        "--token",
        accessToken,
        "--state-dir",
        join(dir, "state"),
      ],
      {
        fetch: (input, init) => worker.fetch(new Request(input, init)),
        credentialsPath: null,
        log: (line) => log.push(line),
        progress: () => {},
      }
    );

    expect(code, log.join("\n")).toBe(0);

    const target = idRow.parse(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE local_part='kiln'"
      ).first()
    ).id;

    expect(
      await hooks.mailboxSql(
        target,
        "SELECT transport_state, transport_error FROM emails WHERE subject LIKE 'Retry %' ORDER BY subject"
      )
    ).toEqual([
      { transport_state: "failed", transport_error: "Delivery interrupted" },
      {
        transport_state: "unconfirmed",
        transport_error: "Delivery interrupted",
      },
    ]);

    const [file] = await hooks.mailboxRows(
      target,
      z.object({ key: z.string() }),
      "SELECT json_extract(attachments_json, '$[0].r2Key') AS key FROM emails WHERE subject='Price list'"
    );

    const restored = await env.MAIL_STORAGE.head(
      required(file, "restored attachment").key
    );

    expect(restored?.size).toBe(bytes.length);
    expect(restored?.etag).toBe(
      new Bun.CryptoHasher("md5").update(bytes).digest("hex")
    );

    const [row] = await hooks.mailboxRows(
      target,
      idRow,
      "SELECT id FROM emails WHERE subject='Price list'"
    );

    const { id } = required(row, "restored message");
    const targetMailbox = mailbox(target);
    const page = await targetMailbox.listBackupEmails(null, 100, 100);

    const old = required(
      page.rows.find((email) => email.id === id)?.pending,
      "backup read before resend"
    );

    await call(
      `/api/mail/messages/${id}/send-again?mailboxId=${target}`,
      "POST"
    );
    const sent = required(await mailbox(target).getEmail(id), "resent message");
    expect(sent.transportState).toBe("submitted");

    const mime = required(
      await env.MAIL_STORAGE.get(
        required(sent.rawMimeR2Key, "archived MIME key")
      ),
      "sent MIME"
    );

    // The previous backup finishes after resend. The next snapshot must use the new MIME.
    await targetMailbox.setBackupHashes([
      {
        id,
        source: old.source,
        sha256: required(stored, "previous hash").backup_sha256,
      },
    ]);
    expect((await targetMailbox.getEmail(id))?.backupSha256).toBeNull();
    await hooks.fetchAndWait(
      new Request(`${origin}/api/admin/backups/run`, {
        method: "POST",
        headers: { cookie, origin },
      })
    );
    await hooks.scheduled({ scheduledTime: Date.now() });
    const rawSent = await mime.arrayBuffer();
    expect((await targetMailbox.getEmail(id))?.backupSha256).toBe(
      new Bun.CryptoHasher("sha256").update(rawSent).digest("hex")
    );

    const delivered = await PostalMime.parse(rawSent);

    const url = required(
      delivered.text?.trim().match(/^Download: (http:\/\/\S+)$/u)?.[1],
      "fresh download link in the resent message"
    );

    expect(delivered.html).toContain(url);
    expect(delivered.html).not.toContain(oldUrl);

    const download = await worker.fetch(new Request(url));
    expect(download.status).toBe(200);
    expect(
      new Bun.CryptoHasher("md5")
        .update(await download.arrayBuffer())
        .digest("hex")
    ).toBe(required(restored, "restored file").etag);
  });

  it("resumes an old snapshot after a temporary batch failure without marking it partial", async () => {
    await env.DB.prepare(
      "CREATE TRIGGER interrupt_batch BEFORE UPDATE OF part ON backup_runs WHEN OLD.part = 1 BEGIN SELECT RAISE(ABORT, 'interrupted batch'); END"
    ).run();

    let id: string;

    try {
      const response = await hooks.fetchAndWait(
        new Request(`${origin}/api/admin/backups/run`, {
          method: "POST",
          headers: { cookie, origin },
        })
      );

      expect(response.status).toBe(202);
      id = idRow.parse(await response.json()).id;
      expect(
        await env.DB.prepare(
          "SELECT part, status FROM backup_runs WHERE id = ?"
        )
          .bind(id)
          .first()
      ).toEqual({ part: 1, status: "running" });
      // Administration → Backups says why the run isn't moving.
      expect((await backupStatus()).latest).toMatchObject({
        id,
        status: "running",
        errors: [expect.stringContaining("interrupted batch")],
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER interrupt_batch").run();
    }

    // The previous batch just committed, even for a run that began two days ago.
    await env.DB.prepare("UPDATE backup_runs SET started_at = ? WHERE id = ?")
      .bind(Date.now() - 48 * 60 * 60 * 1000, id)
      .run();
    await hooks.scheduled({ scheduledTime: Date.now() });
    expect((await backupStatus()).latest).toMatchObject({
      id,
      status: "completed",
      errors: [],
    });

    const manifest = required(
      await env.BACKUP_STORAGE.get(`backups/${id}/complete.json`),
      "published snapshot"
    );

    expect(
      await manifest.json(z.object({ errors: z.array(z.string()) }))
    ).toEqual({ errors: [] });
  });

  it("publishes the replacement before same-day retention removes the previous copy", async () => {
    const before = required((await backupStatus()).latest, "previous snapshot");
    await env.DB.prepare(
      "CREATE TRIGGER interrupt_sweep BEFORE UPDATE OF cursor ON backup_runs WHEN NEW.cursor LIKE '%stage%' BEGIN SELECT RAISE(ABORT, 'interrupted sweep'); END"
    ).run();

    try {
      const response = await hooks.fetchAndWait(
        new Request(`${origin}/api/admin/backups/run`, {
          method: "POST",
          headers: { cookie, origin },
        })
      );

      expect(response.status).toBe(202);
      const { id } = idRow.parse(await response.json());

      const complete = (snapshot: string) =>
        env.BACKUP_STORAGE.head(`backups/${snapshot}/complete.json`);

      expect(await complete(before.id)).toBeNull();
      expect(await complete(id)).not.toBeNull();
    } finally {
      await env.DB.prepare("DROP TRIGGER interrupt_sweep").run();
    }
  });

  it("is for administrators only", async () => {
    const { accessToken } = await mcpAccessToken(cookie, {
      scope: "mail.read",
    });

    const refused = await worker.fetch(
      new Request(`${origin}/api/admin/backups`, {
        headers: { authorization: `Bearer ${accessToken}` },
      })
    );

    expect(refused.status).toBe(403);
    await refused.text();
  });
});
