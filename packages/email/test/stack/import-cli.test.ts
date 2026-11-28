import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { required } from "@open-workspace/core/shared";
import { main, mboxCommand } from "@open-workspace/create/import/cli.ts";
import { z } from "zod";

import { readJson } from "./json.ts";
import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, hooks, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/**
 * The `import` CLI end to end against the stack: it signs in through the
 * browser flow (the "browser" here approves consent as the administrator
 * and follows the redirect to the CLI's loopback server), reads the
 * synthetic Takeout fixture, and uploads it.
 */

const origin = "http://example.test";

const fixture = join(
  import.meta.dirname,
  "../../../create/test/fixtures/takeout.mbox"
);

let cookie = "";
let mailboxId = "";

function deps(log: string[]) {
  return {
    fetch: (input: string, init?: RequestInit) =>
      worker.fetch(new Request(input, init)),
    credentialsPath: null,
    log: (line: string) => log.push(line),
    progress: () => {},
    async openBrowser(url: string) {
      const authorize = await worker.fetch(
        new Request(url, { headers: { cookie }, redirect: "manual" })
      );

      const [, consent] = required(
        required(
          authorize.headers.get("location"),
          "authorize redirects"
        ).match(/\/oidc\/consent\/([^/?#]+)/u),
        "authorize redirects to the consent screen"
      );

      const approved = await worker.fetch(
        new Request(`${origin}/api/oidc/consent/${consent}`, {
          method: "POST",
          headers: { cookie, origin, "content-type": "application/json" },
          body: JSON.stringify({ approved: true }),
        })
      );

      const { redirectTo } = await readJson(
        approved,
        z.object({ redirectTo: z.string() })
      );

      // The loopback callback is the CLI's own server, on this machine.
      await (await fetch(redirectTo)).text();
    },
  };
}

beforeAll(async () => {
  cookie = await bootstrapAdmin("ada@example.test", "Ada Moss");
  mailboxId = required(
    await env.DB.prepare(
      "SELECT id FROM mailboxes WHERE local_part = 'ada'"
    ).first<{ id: string }>(),
    "bootstrap made Ada's mailbox"
  ).id;
});

describe("import CLI", () => {
  it("restores a team through the backup CLI's browser sign-in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-restore-login-"));
    const snapshot = join(dir, "snapshot");

    try {
      await Bun.write(
        join(snapshot, "core.json"),
        JSON.stringify({
          version: 4,
          people: [],
          teams: [
            {
              id: "team_cli_restore",
              name: "CLI restore",
              slug: "cli-restore",
              description: null,
              everyone: false,
              members: [],
            },
          ],
          addresses: [],
          ssoApps: { oidc: [], saml: [] },
          webhooks: [],
          branding: { name: null, logo: null },
        })
      );
      await Bun.write(
        join(snapshot, "complete.json"),
        JSON.stringify({ id: "restore-login", items: 0, errors: [] })
      );

      const log: string[] = [];

      const result = await main(
        [
          "backup",
          snapshot,
          "--workspace",
          origin,
          "--state-dir",
          join(dir, "state"),
        ],
        deps(log)
      );

      expect(result, log.join("\n")).toBe(0);
      expect(
        await env.DB.prepare("SELECT name FROM teams WHERE id = ?")
          .bind("team_cli_restore")
          .first("name")
      ).toBe("CLI restore");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("signs in, imports a Takeout mbox, and resumes without sending it again", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ow-import-e2e-"));

    const args = [
      "mbox",
      fixture,
      "--workspace",
      origin,
      "--into",
      "ada@example.test",
      "--state-dir",
      stateDir,
    ];

    const log: string[] = [];
    expect(await main(args, deps(log)), log.join("\n")).toBe(0);
    expect(log.join("\n")).toContain("5 imported");
    expect(log.join("\n")).toContain("1 skipped");

    const rows = await hooks.mailboxSql(
      mailboxId,
      `
      SELECT e.subject, e.direction, c.mailbox_state, f.name AS folder,
        exists(SELECT 1 FROM email_read_states r WHERE r.email_id = e.id) AS seen
      FROM emails e JOIN conversations c ON c.id = e.conversation_id LEFT JOIN folders f ON f.id = c.folder_id
      ORDER BY e.timeline_at`
    );

    expect(rows).toEqual([
      {
        subject: "Kiln schedule for April",
        direction: "incoming",
        mailbox_state: "active",
        folder: "Clients",
        seen: 1,
      },
      {
        subject: "Re: Kiln schedule for April",
        direction: "outgoing",
        mailbox_state: "active",
        folder: "Clients",
        seen: 0,
      },
      {
        subject: "Your receipt",
        direction: "incoming",
        mailbox_state: "archive",
        folder: null,
        seen: 0,
      },
      {
        subject: "You won a tractor",
        direction: "incoming",
        mailbox_state: "spam",
        folder: null,
        seen: 0,
      },
      {
        subject: "Quarry weekly #12",
        direction: "incoming",
        mailbox_state: "trash",
        folder: null,
        seen: 1,
      },
    ]);

    // The CLI finished the batch: D1 has the counts (one unread-or-not inbox message, read).
    const counts = await env.DB.prepare(
      "SELECT incoming_count FROM mailbox_counts WHERE mailbox_id = ?"
    )
      .bind(mailboxId)
      .first<{ incoming_count: number }>();

    expect(counts).toEqual({ incoming_count: 1 });

    // Resuming skips everything already imported, with a token given outright.
    const token = await signedInToken();
    const resumedLog: string[] = [];
    expect(await main([...args, "--token", token], deps(resumedLog))).toBe(0);
    expect(resumedLog.join("\n")).toContain("0 imported, 5 done before");

    // Without the local state, the workspace still imports nothing twice.
    const freshLog: string[] = [];
    const fresh = mkdtempSync(join(tmpdir(), "ow-import-e2e-"));
    const bundle = join(fresh, "Inbox.mbox");
    await Bun.write(join(bundle, "mbox"), Bun.file(fixture));
    await Bun.write(join(bundle, "table_of_contents"), "Apple Mail index");
    const preview: string[] = [];
    expect(
      await main(
        ["mbox", fresh, "--into", mailboxId, "--dry-run"],
        deps(preview)
      )
    ).toBe(0);
    expect(preview.join("\n")).toContain("6 messages");
    expect(
      await main(
        [
          "mbox",
          bundle,
          "--workspace",
          origin,
          "--into",
          mailboxId,
          "--state-dir",
          fresh,
          "--token",
          token,
        ],
        deps(freshLog)
      )
    ).toBe(0);
    expect(freshLog.join("\n")).toContain("0 imported, 5 already there");

    const [row] = await hooks.mailboxRows(
      mailboxId,
      z.object({ count: z.number() }),
      "SELECT count(*) AS count FROM emails"
    );

    expect(row?.count).toBe(5);
  });

  it("validates each source and previews a thread with labels from a later file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-mbox-preview-"));

    try {
      const inbox = join(dir, "Inbox");
      const sent = join(dir, "Sent");
      const empty = join(dir, "Empty");
      const index = join(dir, "Inbox.msf");
      await Bun.write(
        inbox,
        "From a@example.test Mon Mar  2 10:00:00 2026\nX-GM-THRID: 123\nX-Gmail-Labels: Inbox,Unread\n\nQuestion\n"
      );
      await Bun.write(
        sent,
        "From b@example.test Mon Mar  2 11:00:00 2026\nFrom: ada@example.test\nTo: client@example.net\nSubject: Client proposal\nX-GM-THRID: 123\nX-Gmail-Labels: Sent,Proposals\n\nAnswer\n"
      );
      await Bun.write(empty, "");
      await Bun.write(index, "Thunderbird index");
      const preview: string[] = [];

      const flags = [
        "--into",
        mailboxId,
        "--dry-run",
        "--archived-labels",
        "folder",
      ];

      expect(
        await main(["mbox", inbox, empty, sent, ...flags], deps(preview))
      ).toBe(0);
      expect(preview.join("\n")).toContain("2 messages");
      expect(preview).toContain("  folders: Proposals 1");
      expect(preview).toContain("  unread: 1");

      const sentOnly: string[] = [];
      expect(await main(["mbox", sent, ...flags], deps(sentOnly))).toBe(0);
      expect(sentOnly).toContain("  places: sent 1");
      expect(sentOnly).toContain("  folders: none");

      const imported: string[] = [];
      expect(
        await main(
          [
            "mbox",
            sent,
            "--workspace",
            origin,
            "--into",
            mailboxId,
            "--archived-labels",
            "folder",
            "--state-dir",
            dir,
            "--token",
            await signedInToken(),
          ],
          deps(imported)
        ),
        imported.join("\n")
      ).toBe(0);
      expect(imported.join("\n")).toContain("1 imported");
      expect(
        await hooks.mailboxSql(
          mailboxId,
          "SELECT direction, transport_state FROM emails WHERE subject = ?",
          "Client proposal"
        )
      ).toEqual([{ direction: "outgoing", transport_state: "submitted" }]);
      expect(
        await hooks.mailboxSql(
          mailboxId,
          "SELECT id FROM folders WHERE name = ?",
          "Proposals"
        )
      ).toEqual([]);

      await expect(
        mboxCommand([inbox, index, ...flags], deps([]))
      ).rejects.toThrow(`No mbox messages found in ${index}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says where it may import when the target is not allowed", async () => {
    const log: string[] = [];
    const errors: string[] = [];
    const { error } = console;
    console.error = (line: string) => errors.push(line);

    try {
      expect(
        await main(
          [
            "mbox",
            fixture,
            "--workspace",
            origin,
            "--into",
            "nobody@example.test",
            "--token",
            await signedInToken(),
          ],
          deps(log)
        )
      ).toBe(1);
    } finally {
      console.error = error;
    }

    expect(errors.join("\n")).toContain(
      "You may not import into nobody@example.test"
    );
    expect(errors.join("\n")).toContain("ada@example.test");
  });
});

/** An access token from the CLI's own sign-in, for runs that pass --token. */
async function signedInToken() {
  const { OAuthSession } =
    await import("@open-workspace/create/import/oauth.ts");

  const session = await OAuthSession.login({
    workspace: origin,
    scopes: ["mail.organize", "admin.import_mail"],
    ...deps([]),
  });

  return session.token();
}
