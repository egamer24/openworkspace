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

const invite = (name: string, email: string) =>
  call("/api/admin/invitations", { method: "POST", json: { name, email } });

/** Invites a person and lets them join; their id. */
async function person(name: string, email: string) {
  const invited = await invite(name, email);

  const { userId } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(invited.body).accessLink;

  await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(userId)
    .run();

  return userId;
}

const disable = (userId: string) =>
  call(`/api/admin/users/${userId}`, {
    method: "PATCH",
    json: { status: "disabled" },
  });

const userRow = (userId: string) =>
  env.DB.prepare("SELECT status FROM users WHERE id = ?").bind(userId).first();

const setting = (key: string) =>
  env.DB.prepare("SELECT value FROM settings WHERE key = ?")
    .bind(key)
    .first("value");

async function createTeam(slug: string, members: unknown[]) {
  const created = await call("/api/admin/teams", {
    method: "POST",
    json: { name: slug, slug, description: null, members },
  });

  return {
    status: created.status,
    teamId: z.object({ teamId: z.string() }).safeParse(created.body).data
      ?.teamId,
  };
}

/** A team's members as the admin screen lists them. */
async function membersOf(teamId: string) {
  const state = z
    .object({
      teams: z.array(
        z.object({
          id: z.string(),
          members: z.array(
            z.object({ userId: z.string(), permissions: z.array(z.string()) })
          ),
        })
      ),
    })
    .parse((await call("/api/admin/state")).body);

  return state.teams.find((team) => team.id === teamId)?.members;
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

afterAll(() => hooks.call("modules.recordPeopleHooks", false));

describe("adding a person", () => {
  it("writes what the modules set up for them in the same batch", async () => {
    await hooks.call("modules.recordPeopleHooks", true);

    const userId = await person("Made", "made@example.test");

    expect(await setting(`created:${userId}`)).toBe("made@example.test");
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `created ${userId}`,
    ]);
  });

  it("is refused, leaving nobody, when a module's statement fails", async () => {
    await hooks.call("modules.recordPeopleHooks", true, {
      failCreating: true,
    });

    const refused = await invite("Clash", "clash@example.test");

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: { message: "Email address is already in use" },
    });
    expect(
      await env.DB.prepare("SELECT id FROM users WHERE email = ?")
        .bind("clash@example.test")
        .first()
    ).toBeNull();
    expect(await hooks.call("modules.hookCalls")).toEqual([]);
  });
});

describe("a module whose hook fails", () => {
  it("doesn't keep later modules' hooks from running", async () => {
    await hooks.call("modules.recordPeopleHooks", true, {
      failingFirst: true,
    });

    // Followed up after it is stored: logged, not undone.
    const userId = await person("Logged", "logged@example.test");
    const { status, teamId } = await createTeam("logged", [{ userId }]);

    expect(status).toBe(201);
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `created ${userId}`,
      `teams ${teamId}`,
    ]);
  });
});

describe("changing a person", () => {
  it("renames with the modules, and tells them their teams changed", async () => {
    await hooks.call("modules.recordPeopleHooks", true);
    const userId = await person("Old", "renamed@example.test");
    const { teamId } = await createTeam("renamed", [{ userId }]);
    await hooks.call("modules.hookCalls");

    const renamed = await call(`/api/admin/users/${userId}`, {
      method: "PATCH",
      json: { name: "New" },
    });

    expect(renamed.status).toBe(200);
    expect(await setting(`renamed:${userId}`)).toBe("New");
    expect(await hooks.call("modules.hookCalls")).toEqual([]);

    // Disabled, they leave their teams and the team for everyone.
    expect((await disable(userId)).status).toBe(200);
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `teams ${[teamId, "team_everyone"].toSorted().join(",")}`,
    ]);
  });
});

describe("a team's members", () => {
  it("hold every team permission unless given some, and only known ones", async () => {
    await hooks.call("modules.recordPeopleHooks", true);
    const userId = await person("Member", "member@example.test");

    const unknown = await createTeam("unknown", [
      { userId, permissions: ["fly"] },
    ]);

    expect(unknown.status).toBe(400);

    const teamId = required(
      (await createTeam("posters", [{ userId }])).teamId,
      "the team was created"
    );

    expect(await membersOf(teamId)).toEqual([
      { userId, permissions: ["post", "edit"] },
    ]);

    await hooks.call("modules.hookCalls");

    const changed = await call(`/api/admin/teams/${teamId}`, {
      method: "PATCH",
      json: { members: { added: [{ userId, permissions: ["post"] }] } },
    });

    expect(changed.status).toBe(200);
    expect(await membersOf(teamId)).toEqual([
      { userId, permissions: ["post"] },
    ]);
    expect(await hooks.call("modules.hookCalls")).toEqual([`teams ${teamId}`]);

    // Everyone on a team for everyone holds them all.
    expect(
      await env.DB.prepare(
        "SELECT permissions FROM team_membership WHERE team_id = 'team_everyone' AND user_id = ?"
      )
        .bind(userId)
        .first("permissions")
    ).toBeNull();
  });

  it("keep a team that a module's row still names from being deleted", async () => {
    const { teamId } = await createTeam("held", []);

    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS test_team_things (team_id text NOT NULL REFERENCES teams(id))"
    ).run();
    await env.DB.prepare("INSERT INTO test_team_things VALUES (?)")
      .bind(teamId)
      .run();

    const held = await call(`/api/admin/teams/${teamId}`, { method: "DELETE" });

    expect(held.status).toBe(409);

    await env.DB.prepare("DELETE FROM test_team_things").run();

    expect(
      (await call(`/api/admin/teams/${teamId}`, { method: "DELETE" })).status
    ).toBe(200);
  });
});

describe("deleting a person", () => {
  it("is refused while they are active, and for oneself", async () => {
    await hooks.call("modules.recordPeopleHooks", true);
    const userId = await person("Active", "active@example.test");

    const active = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(active.status).toBe(409);
    expect(await userRow(userId)).toEqual({ status: "active" });

    const self = await call(`/api/admin/users/${adminId}`, {
      method: "DELETE",
    });

    expect(self.status).toBe(400);
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `created ${userId}`,
    ]);
  });

  it("runs the modules' hook, then deletes their row", async () => {
    await hooks.call("modules.recordPeopleHooks", true);
    const userId = await person("Gone", "gone@example.test");

    // A team they made stays, as the administrator's.
    await env.DB.prepare(
      `INSERT INTO teams (id, name, slug, everyone, created_by_user_id, created_at, updated_at)
       VALUES ('tem_theirs', 'Theirs', 'theirs', 0, ?, 0, 0)`
    )
      .bind(userId)
      .run();

    expect((await disable(userId)).status).toBe(200);
    await hooks.call("modules.hookCalls");

    const deleted = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(deleted.status).toBe(200);
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `erased ${userId} by ${adminId}`,
    ]);
    expect(await userRow(userId)).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT created_by_user_id AS createdBy FROM teams WHERE id = 'tem_theirs'"
      ).first()
    ).toEqual({ createdBy: adminId });
  });

  it("stops before anything of core's goes when a module fails", async () => {
    await hooks.call("modules.recordPeopleHooks", true, {
      failingFirst: true,
    });
    const userId = await person("Kept", "kept@example.test");

    expect((await disable(userId)).status).toBe(200);
    await hooks.call("modules.hookCalls");

    const refused = await call(`/api/admin/users/${userId}`, {
      method: "DELETE",
    });

    expect(refused.status).toBe(502);
    expect(await userRow(userId)).toEqual({ status: "disabled" });
    // The later module's hook ran all the same; trying again repeats it.
    expect(await hooks.call("modules.hookCalls")).toEqual([
      `erased ${userId} by ${adminId}`,
    ]);
  });
});
