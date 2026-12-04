import { describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { draftFileKey } from "@open-workspace/email/worker/mail/uploads.ts";
import { z } from "zod";

import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, hooks, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

async function adminCall(
  cookie: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const response = await worker.fetch(
    new Request(`http://example.test/api/admin${path}`, {
      method: init.method ?? "GET",
      headers: {
        cookie,
        origin: "http://example.test",
        "content-type": "application/json",
      },
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );

  const body: unknown = await response.json();

  return { status: response.status, body };
}

const count = z.array(z.object({ count: z.number() }));

describe("deleting a person", () => {
  it("deletes what mail keeps for them, in team mailboxes too", async () => {
    const cookie = await bootstrapAdmin();

    const invited = await adminCall(cookie, "/invitations", {
      method: "POST",
      json: { name: "Leaver", email: "leaver@example.test" },
    });

    const { userId } = z
      .object({ accessLink: z.object({ userId: z.string() }) })
      .parse(invited.body).accessLink;

    const team = await adminCall(cookie, "/teams", {
      method: "POST",
      json: {
        name: "Support",
        slug: "support",
        description: null,
        everyone: false,
        members: [{ userId, permissions: ["send_mail"] }],
      },
    });

    const { teamId } = z.object({ teamId: z.string() }).parse(team.body);

    const inbox = await adminCall(cookie, "/mailboxes", {
      method: "POST",
      json: {
        address: "support@example.test",
        displayName: "Support",
        ownerUserId: null,
        teamId,
        delivery: "inbox",
        listPosting: "workspace",
      },
    });

    const { mailboxId } = z.object({ mailboxId: z.string() }).parse(inbox.body);

    // What they left in the team's inbox and outside it.
    await hooks.mailboxSql(
      mailboxId,
      `INSERT INTO drafts (user_id, id, kind, to_json, cc_json, bcc_json, subject, body_text, version, updated_at)
       VALUES (?, 'drf_1', 'compose', '[]', '[]', '[]', 'Unsent', '', 1, 0)`,
      userId
    );
    await hooks.mailboxSql(
      mailboxId,
      "INSERT INTO spam_undo_receipts (id, user_id, receipt, expires_at) VALUES ('und_1', ?, '{}', ?)",
      userId,
      Date.now() + 60_000
    );

    const objects = [
      draftFileKey(mailboxId, userId, "upl_draft"),
      `composer-uploads/${mailboxId}/${userId}/upl_new/immutable`,
      `signatures/${userId}/img_1`,
    ];

    await Promise.all(objects.map((key) => env.MAIL_STORAGE.put(key, "bytes")));
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO mailbox_read_counts (mailbox_id, user_id, read_count) VALUES (?, ?, 1)"
      ).bind(mailboxId, userId),
      env.DB.prepare(
        "INSERT INTO signatures (user_id, html, text, images) VALUES (?, '', '', '[]')"
      ).bind(userId),
    ]);

    const personal = required(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE owner_user_id = ? AND is_primary = 1"
      )
        .bind(userId)
        .first<{ id: string }>(),
      "an invited person has a primary mailbox"
    ).id;

    const disabled = await adminCall(cookie, `/users/${userId}`, {
      method: "PATCH",
      json: { status: "disabled" },
    });

    expect(disabled.status).toBe(200);

    const deleted = await adminCall(cookie, `/users/${userId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(200);

    expect(
      count.parse(
        await hooks.mailboxSql(
          mailboxId,
          `SELECT (SELECT count(*) FROM drafts WHERE user_id = ?1)
             + (SELECT count(*) FROM spam_undo_receipts WHERE user_id = ?1) AS count`,
          userId
        )
      )
    ).toEqual([{ count: 0 }]);

    for (const key of objects) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- three keys
      expect(await env.MAIL_STORAGE.head(key)).toBeNull();
    }

    expect(
      await env.DB.prepare(
        `SELECT (SELECT count(*) FROM mailbox_read_counts WHERE user_id = ?1)
           + (SELECT count(*) FROM signatures WHERE user_id = ?1)
           + (SELECT count(*) FROM users WHERE id = ?1)
           + (SELECT count(*) FROM mailboxes WHERE id = ?2) AS count`
      )
        .bind(userId, personal)
        .first()
    ).toEqual({ count: 0 });
  });
});
