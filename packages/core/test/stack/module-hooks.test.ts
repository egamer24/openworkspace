import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";
let adminId = "";

async function call(
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const response = await worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers: {
        cookie: adminCookie,
        origin,
        "content-type": "application/json",
      },
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );

  const body: unknown = await response.json();

  return { status: response.status, body };
}

/** Invites a person and lets them join; their id and primary mailbox's. */
async function person(name: string, email: string) {
  const invited = await call("/api/admin/invitations", {
    method: "POST",
    json: { name, email },
  });

  const { userId } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(invited.body).accessLink;

  await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(userId)
    .run();

  const mailboxId = required(
    await env.DB.prepare(
      "SELECT id FROM mailboxes WHERE owner_user_id = ? AND is_primary = 1"
    )
      .bind(userId)
      .first<{ id: string }>(),
    "a person has a primary mailbox"
  ).id;

  return { userId, mailboxId };
}

const disable = (userId: string) =>
  call(`/api/admin/users/${userId}`, {
    method: "PATCH",
    json: { status: "disabled" },
  });

const userRow = (userId: string) =>
  env.DB.prepare("SELECT status FROM users WHERE id = ?").bind(userId).first();

const mailboxCount = (userId: string) =>
  env.DB.prepare(
    "SELECT count(*) AS count FROM mailboxes WHERE owner_user_id = ?"
  )
    .bind(userId)
    .first("count");

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );
  adminId = required(
    await env.DB.prepare("SELECT id FROM users LIMIT 1").first<{
      id: string;
    }>(),
    "the administrator exists"
  ).id;
});

afterAll(() => hooks.call("modules.recordAddressHooks", false));

describe("a module whose hook fails", () => {
  it("doesn't keep later modules' hooks from running", async () => {
    await hooks.call("modules.recordAddressHooks", true, true);

    const created = await call("/api/admin/mailboxes", {
      method: "POST",
      json: {
        address: "hooks@example.test",
        displayName: "Hooks",
        ownerUserId: adminId,
        teamId: null,
        delivery: "inbox",
        listPosting: "workspace",
      },
    });

    // Saving is logged, not undone.
    expect(created.status).toBe(201);

    const { mailboxId } = z
      .object({ mailboxId: z.string() })
      .parse(created.body);

    expect(await hooks.call("modules.addressHookCalls")).toEqual([
      `saved ${mailboxId}`,
    ]);

    // Deleting answers the failure, so it can be repeated.
    const deleted = await call(`/api/admin/mailboxes/${mailboxId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(500);
    expect(await hooks.call("modules.addressHookCalls")).toEqual([
      `deleted ${mailboxId}`,
    ]);
  });
});

describe("deleting a person", () => {
  it("is refused while they are active, and for oneself", async () => {
    await hooks.call("modules.recordAddressHooks", true);
    const { userId } = await person("Active", "active@example.test");

    const active = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(active.status).toBe(409);
    expect(await userRow(userId)).toEqual({ status: "active" });

    const self = await call(`/api/admin/users/${adminId}`, {
      method: "DELETE",
    });

    expect(self.status).toBe(400);
    expect(await hooks.call("modules.addressHookCalls")).not.toContain(
      `erased ${userId}`
    );
  });

  it("runs the modules' hook, then deletes their addresses and row", async () => {
    await hooks.call("modules.recordAddressHooks", true);
    const { userId, mailboxId } = await person("Gone", "gone@example.test");

    // A team they made stays, as the administrator's.
    await env.DB.prepare(
      `INSERT INTO teams (id, name, slug, everyone, created_by_user_id, created_at, updated_at)
       VALUES ('tem_theirs', 'Theirs', 'theirs', 0, ?, 0, 0)`
    )
      .bind(userId)
      .run();

    expect((await disable(userId)).status).toBe(200);
    await hooks.call("modules.addressHookCalls");

    const deleted = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(200);
    expect(await hooks.call("modules.addressHookCalls")).toEqual([
      `erased ${userId}`,
      `deleted ${mailboxId}`,
    ]);
    expect(await userRow(userId)).toBeNull();
    expect(await mailboxCount(userId)).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT created_by_user_id AS createdBy FROM teams WHERE id = 'tem_theirs'"
      ).first()
    ).toEqual({ createdBy: adminId });
  });

  it("stops before anything of core's goes when a module fails", async () => {
    await hooks.call("modules.recordAddressHooks", true, true);
    const { userId } = await person("Kept", "kept@example.test");

    expect((await disable(userId)).status).toBe(200);
    await hooks.call("modules.addressHookCalls");

    const refused = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(refused.status).toBe(502);
    expect(await userRow(userId)).toEqual({ status: "disabled" });
    expect(await mailboxCount(userId)).toBe(1);
    // The later module's hook ran all the same; trying again repeats it.
    expect(await hooks.call("modules.addressHookCalls")).toEqual([
      `erased ${userId}`,
    ]);
  });
});
