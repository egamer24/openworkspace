import { expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { z } from "zod";

import { readJson } from "./json.ts";
import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, hooks, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/**
 * A mailbox with more new mail than one backup batch stores (100) is
 * finished by the next batch, from where the first one stopped.
 */

const origin = "http://example.test";

const latest = z.object({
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

it("continues mail and large drafts across backup batches", async () => {
  const cookie = await bootstrapAdmin("ada@example.test", "Ada Moss");

  const { id: mailboxId } = z
    .object({ id: z.string() })
    .parse(await env.DB.prepare("SELECT id FROM mailboxes").first());

  for (let index = 0; index < 111; index += 1) {
    const url = new URL(
      `${origin}/api/mail/import/mailboxes/${mailboxId}/messages`
    );

    url.searchParams.set("sourceId", `m${index}`);

    // oxlint-disable-next-line eslint/no-await-in-loop -- one import after another
    const response = await worker.fetch(
      new Request(url, {
        method: "POST",
        headers: { cookie, "content-type": "message/rfc822" },
        body: [
          "From: Rosa Quill <rosa@fernhollow.example>",
          "To: ada@example.test",
          `Subject: Note ${index}`,
          "Date: Tue, 03 Mar 2026 10:00:00 +0000",
          `Message-ID: <m${index}@fernhollow.example>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          `Body ${index}.`,
          "",
        ].join("\r\n"),
      })
    );

    expect(response.status).toBe(201);
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await response.json();
  }

  // All originals are in R2. Returning their parsed text in the listing would exceed the RPC limit.
  await hooks.mailboxSql(
    mailboxId,
    "UPDATE emails SET body_text = ?, quoted_text = ?",
    "a".repeat(180_000),
    "b".repeat(180_000)
  );

  // The draft bodies together exceed the 32 MiB RPC limit; each row fits comfortably.
  const user = z
    .object({ id: z.string() })
    .parse(await env.DB.prepare("SELECT id FROM users").first());

  const body = "a".repeat(140_000);
  const html = `<p>${body}</p>`;
  await hooks.mailboxSql(
    mailboxId,
    `
    WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM numbers WHERE i<90)
    INSERT INTO drafts(user_id,id,kind,to_json,cc_json,bcc_json,subject,body_text,body_html,editor_html,version,updated_at)
    SELECT ?, 'drf_batch_' || i, 'compose','[]','[]','[]','Notes',?,?,?,1,i FROM numbers`,
    user.id,
    body,
    html,
    html
  );

  const run = await hooks.fetchAndWait(
    new Request(`${origin}/api/admin/backups/run`, {
      method: "POST",
      headers: { cookie, origin },
    })
  );

  expect(run.status).toBe(202);
  await run.json();
  // The first batch stops after 100 new messages; the cron takes the rest.
  await hooks.scheduled({ scheduledTime: Date.now() });

  const status = await readJson(
    await worker.fetch(
      new Request(`${origin}/api/admin/backups`, { headers: { cookie } })
    ),
    latest
  );

  expect(status.latest).toMatchObject({
    status: "completed",
    newObjectCount: 201,
    errors: [],
  });

  const indexes = await env.BACKUP_STORAGE.list({
    prefix: `backups/${status.latest?.id}/email/ada@example.test/`,
  });

  const ids: string[] = [];

  const savedDraft = z.object({
    id: z.string(),
    bodyText: z.string(),
    bodyHtml: z.string(),
    editorHtml: z.string(),
  });

  /* oxlint-disable eslint/no-await-in-loop -- read and verify one large snapshot object at a time */
  for (const index of indexes.objects) {
    const object = required(await env.BACKUP_STORAGE.get(index.key), index.key);
    const lines = (await object.text()).trim().split("\n");

    for (const line of lines) {
      const entry = z
        .object({ kind: z.string().optional(), object: z.string() })
        .parse(JSON.parse(line));

      if (entry.kind !== "draft") continue;

      const saved = required(
        await env.BACKUP_STORAGE.get(`backups/objects/${entry.object}`),
        entry.object
      );

      const draft = await saved.json(savedDraft);
      expect(draft.bodyText).toBe(body);
      expect(draft.bodyHtml).toBe(html);
      expect(draft.editorHtml).toBe(html);
      ids.push(draft.id);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */

  expect(ids.sort()).toEqual(
    Array.from({ length: 90 }, (_, i) => `drf_batch_${i + 1}`).sort()
  );
});
