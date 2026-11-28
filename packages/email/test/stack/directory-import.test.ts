import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { required } from "@open-workspace/core/shared";
import { mcpAccessToken } from "@open-workspace/core/testing";
import { main } from "@open-workspace/create/import/cli.ts";

import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

/**
 * `import people` against the stack, from a saved Google directory (the
 * Directory API itself cannot be reached here): members, alias mailboxes,
 * teams and their addresses through the admin API, and the invitation CSV.
 */

const origin = "http://example.test";

const directory = join(
  import.meta.dirname,
  "../../../create/test/fixtures/google-directory.json"
);

let token = "";

function deps(log: string[]) {
  return {
    fetch: (input: string, init?: RequestInit) =>
      worker.fetch(new Request(input, init)),
    credentialsPath: null,
    log: (line: string) => log.push(line),
  };
}

beforeAll(async () => {
  const cookie = await bootstrapAdmin();
  token = (
    await mcpAccessToken(cookie, {
      scope: "people.read admin.people admin.teams",
    })
  ).accessToken;
});

describe("directory import", () => {
  it("plans without changing anything, then creates people, mailboxes and teams once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-people-"));
    const invites = join(dir, "invites.csv");

    const args = [
      "people",
      "--from-directory",
      directory,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      invites,
    ];

    const planned: string[] = [];
    expect(await main([...args, "--dry-run"], deps(planned))).toBe(0);
    expect(planned).toContain(
      "team     Studio (studio): 2 members (team inboxes: read and send)"
    );
    expect(planned.at(-1)).toBe("Dry run: 10 changes planned, none made.");
    expect(
      required(
        await env.DB.prepare("SELECT count(*) AS n FROM users").first<{
          n: number;
        }>(),
        "count(*) gives a row"
      ).n
    ).toBe(1);

    const log: string[] = [];
    expect(await main(args, deps(log)), log.join("\n")).toBe(0);
    expect(log.at(-1)).toBe("10 changes made, 0 failed.");

    const people = await env.DB.prepare(
      "SELECT name, status FROM users ORDER BY name"
    ).all<{ name: string; status: string }>();

    expect(people.results).toEqual([
      { name: "Ada Moss", status: "invited" },
      { name: "Admin", status: "active" },
      { name: "Juniper Vale", status: "invited" },
    ]);

    const mailboxes = await env.DB.prepare(`
      SELECT m.local_part AS local, m.delivery, m.list_posting AS posting, u.name AS owner, t.slug AS team
      FROM mailboxes m LEFT JOIN users u ON u.id = m.owner_user_id LEFT JOIN teams t ON t.id = m.team_id
      ORDER BY m.local_part`).all<Record<string, string | null>>();

    expect(mailboxes.results).toEqual([
      {
        local: "ada",
        delivery: "inbox",
        posting: "workspace",
        owner: "Ada Moss",
        team: null,
      },
      {
        local: "ada.moss",
        delivery: "alias",
        posting: "workspace",
        owner: "Ada Moss",
        team: null,
      },
      {
        local: "admin",
        delivery: "inbox",
        posting: "workspace",
        owner: "Admin",
        team: null,
      },
      {
        local: "atelier",
        delivery: "alias",
        posting: "workspace",
        owner: null,
        team: "studio",
      },
      {
        local: "help",
        delivery: "inbox",
        posting: "anyone",
        owner: null,
        team: "help",
      },
      {
        local: "juniper",
        delivery: "inbox",
        posting: "workspace",
        owner: "Juniper Vale",
        team: null,
      },
      {
        local: "kiln-crew",
        delivery: "list",
        posting: "workspace",
        owner: null,
        team: "kiln-crew",
      },
      {
        local: "studio",
        delivery: "list",
        posting: "members",
        owner: null,
        team: "studio",
      },
    ]);

    const aliases = await env.DB.prepare(`
      SELECT a.local_part AS alias, m.local_part AS target FROM mailboxes a
      JOIN mailboxes m ON m.id = a.alias_of ORDER BY a.local_part
    `).all();

    expect(aliases.results).toEqual([
      { alias: "ada.moss", target: "ada" },
      { alias: "atelier", target: "studio" },
    ]);

    const teams = await env.DB.prepare(`
      SELECT t.slug, t.everyone, (SELECT count(*) FROM team_members tm WHERE tm.team_id = t.id) AS members
      FROM teams t ORDER BY t.slug`).all<{
      slug: string;
      everyone: number;
      members: number;
    }>();

    expect(teams.results).toEqual([
      // The workspace's own Everyone team, then the imported ones.
      { slug: "everyone", everyone: 1, members: 0 },
      { slug: "help", everyone: 1, members: 0 },
      { slug: "kiln-crew", everyone: 0, members: 1 },
      { slug: "studio", everyone: 0, members: 2 },
    ]);

    const csv = readFileSync(invites, "utf-8").trim().split("\n");
    expect(csv[0]).toBe("name,email,invitation_url,expires_at");
    expect(
      csv.slice(1).map((row) => row.split(",").slice(0, 2).join(","))
    ).toEqual([
      "Ada Moss,ada@example.test",
      "Juniper Vale,juniper@example.test",
    ]);
    expect(csv[1]).toMatch(/,http:\/\/example\.test\/invite\/[^,]+,/u);

    const conflicts = join(dir, "conflicting-aliases.json");
    writeFileSync(
      conflicts,
      JSON.stringify({
        users: [
          {
            email: "ada@example.test",
            name: "Ada Moss",
            suspended: false,
            isAdmin: false,
            aliases: [
              "ada.moss@example.test",
              "admin@example.test",
              "atelier@example.test",
            ],
          },
        ],
        groups: [],
      })
    );
    const conflicting: string[] = [];
    expect(
      await main(
        [
          "people",
          "--from-directory",
          conflicts,
          "--workspace",
          origin,
          "--token",
          token,
        ],
        deps(conflicting)
      )
    ).toBe(0);
    expect(conflicting).toContain("exists   ada.moss@example.test");
    expect(conflicting).toContain(
      "skip     admin@example.test: alias of ada@example.test already belongs to admin@example.test"
    );
    expect(conflicting).toContain(
      "skip     atelier@example.test: alias of ada@example.test already belongs to team Studio"
    );
    expect(conflicting.at(-1)).toBe("0 changes made, 0 failed.");

    // Again: everything is there already.
    const again: string[] = [];
    expect(await main(args, deps(again))).toBe(0);
    expect(again.at(-1)).toBe("0 changes made, 0 failed.");
  });

  it("skips a local team with the same handle and resumes its own addressless team", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-people-teams-"));
    const source = join(dir, "directory.json");

    const local = await worker.fetch(
      new Request(`${origin}/api/admin/teams`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Local sales",
          slug: "sales",
          description: null,
          members: [],
        }),
      })
    );

    expect(local.status).toBe(201);
    await local.json();
    writeFileSync(
      source,
      JSON.stringify({
        users: [],
        groups: ["sales", "procurement"].map((name) => ({
          email: `${name}@example.test`,
          name,
          description: null,
          aliases: [],
          members: ["admin@example.test"],
          sharedInbox: false,
          membersCanSend: null,
          posting: "members",
        })),
      })
    );

    const args = [
      "people",
      "--from-directory",
      source,
      "--workspace",
      origin,
      "--token",
      token,
    ];

    const log: string[] = [];
    const normal = deps(log);
    expect(
      await main(args, {
        ...normal,
        fetch: (input, init) =>
          new URL(input).pathname === "/api/admin/mailboxes" &&
          init?.method === "POST"
            ? Promise.resolve(new Response(null, { status: 400 }))
            : normal.fetch(input, init),
      })
    ).toBe(1);
    expect(await main(args, normal), log.join("\n")).toBe(0);
    expect(
      log.some((line) =>
        line.includes("team handle sales already belongs to another team")
      )
    ).toBe(true);

    const teams =
      await env.DB.prepare(`SELECT slug, (SELECT count(*) FROM team_members WHERE team_id=t.id) AS members,
      (SELECT count(*) FROM mailboxes WHERE team_id=t.id) AS addresses FROM teams t
      WHERE slug IN ('sales','procurement') ORDER BY slug`).all();

    expect(teams.results).toEqual([
      { slug: "procurement", members: 1, addresses: 1 },
      { slug: "sales", members: 0, addresses: 0 },
    ]);
  });

  it("brings a group bigger than one request takes in whole", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-people-big-"));
    const crowd = join(dir, "directory.json");

    const people = Array.from({ length: 520 }, (_, index) => ({
      email: `crowd${index}@example.test`,
      name: `Crowd Member ${index}`,
      aliases: [],
      suspended: false,
      isAdmin: false,
    }));

    writeFileSync(
      crowd,
      JSON.stringify({
        users: people,
        groups: [
          {
            email: "crowd@example.test",
            name: "Crowd",
            description: null,
            aliases: [],
            members: people.map((person) => person.email),
            sharedInbox: false,
            membersCanSend: null,
            posting: "members",
          },
        ],
      })
    );

    const log: string[] = [];

    const args = [
      "people",
      "--from-directory",
      crowd,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      join(dir, "invites.csv"),
    ];

    expect(await main(args, deps(log)), log.join("\n")).toBe(0);
    expect(log.at(-1)).toBe("522 changes made, 0 failed.");

    const members = async () =>
      required(
        await env.DB.prepare(
          "SELECT count(*) AS n FROM team_members tm JOIN teams t ON t.id = tm.team_id WHERE t.slug = 'crowd'"
        ).first<{ n: number }>(),
        "count(*) gives a row"
      ).n;

    expect(await members()).toBe(520);

    // A run whose last request for the team failed left it short.
    await env.DB.prepare(
      `DELETE FROM team_members WHERE rowid IN (
         SELECT tm.rowid FROM team_members tm JOIN teams t ON t.id = tm.team_id
         WHERE t.slug = 'crowd' ORDER BY tm.user_id LIMIT 20)`
    ).run();
    expect(await members()).toBe(500);

    const offTeam = async () =>
      (
        await env.DB.prepare(
          `SELECT m.local_part || '@' || m.domain AS email FROM users u
           JOIN mailboxes m ON m.owner_user_id = u.id AND m.is_primary = 1
           WHERE m.local_part LIKE 'crowd%' AND u.id NOT IN (
             SELECT tm.user_id FROM team_members tm JOIN teams t ON t.id = tm.team_id
             WHERE t.slug = 'crowd')
           ORDER BY email`
        ).all<{ email: string }>()
      ).results.map((row) => row.email);

    const [disabled = "", ...missing] = await offTeam();

    expect(missing).toHaveLength(19);

    // Someone disabled since is not added again.
    await env.DB.prepare(
      `UPDATE users SET status = 'disabled' WHERE id =
         (SELECT owner_user_id FROM mailboxes WHERE local_part || '@' || domain = ?)`
    )
      .bind(disabled)
      .run();

    const planned: string[] = [];
    expect(await main([...args, "--dry-run"], deps(planned))).toBe(0);

    const toAdd = required(
      planned.find((line) =>
        line.startsWith(
          "members  team crowd (team inboxes: read and send): add "
        )
      ),
      "the plan lists who it adds to crowd"
    );

    expect(
      toAdd
        .slice("members  team crowd (team inboxes: read and send): add ".length)
        .split(", ")
        .toSorted()
    ).toEqual(missing);
    expect(planned.at(-1)).toBe("Dry run: 1 changes planned, none made.");

    const again: string[] = [];
    expect(await main(args, deps(again)), again.join("\n")).toBe(0);
    expect(again.at(-1)).toBe("1 changes made, 0 failed.");
    expect(await members()).toBe(519);
    expect(await offTeam()).toEqual([disabled]);
  });

  it("goes on with a team whose answer was lost after it was saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-people-lost-"));
    const saved = join(dir, "directory.json");

    writeFileSync(
      saved,
      JSON.stringify({
        users: [
          {
            email: "relay-member@example.test",
            name: "Relay Member",
            aliases: [],
            suspended: false,
            isAdmin: false,
          },
        ],
        groups: [
          {
            email: "relay@example.test",
            name: "Relay",
            description: null,
            aliases: [],
            members: ["relay-member@example.test"],
            sharedInbox: false,
            membersCanSend: null,
            posting: "members",
          },
        ],
      })
    );

    const log: string[] = [];
    let lost = 0;

    // The first team request is saved, and its answer lost on the way back.
    const losing = {
      ...deps(log),
      fetch: async (input: string, init?: RequestInit) => {
        const response = await worker.fetch(new Request(input, init));

        if (
          init?.method === "POST" &&
          new URL(input).pathname === "/api/admin/teams" &&
          lost === 0
        ) {
          lost += 1;
          await response.body?.cancel();

          return new Response("Bad gateway", { status: 502 });
        }

        return response;
      },
    };

    const args = [
      "people",
      "--from-directory",
      saved,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      join(dir, "invites.csv"),
    ];

    expect(await main(args, losing), log.join("\n")).toBe(0);
    expect(lost).toBe(1);
    expect(log.at(-1)).toBe("3 changes made, 0 failed.");

    const relay = await env.DB.prepare(`
      SELECT m.local_part AS local, t.slug,
        (SELECT count(*) FROM team_members tm WHERE tm.team_id = t.id) AS members
      FROM teams t LEFT JOIN mailboxes m ON m.team_id = t.id
      WHERE t.name = 'Relay'`).all();

    expect(relay.results).toEqual([
      { local: "relay", slug: "relay", members: 1 },
    ]);
  });

  it("stops the directory import when the session expires", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-expired-import-"));
    const csv = join(dir, "people.csv");
    writeFileSync(
      csv,
      "type,name,email,groups\nuser,Lee,lee@example.test,\nuser,Sam,sam@example.test,\n"
    );
    let invitations = 0;

    const result = await main(
      [
        "idp",
        "csv",
        "--file",
        csv,
        "--workspace",
        origin,
        "--token",
        token,
        "--invites",
        join(dir, "invites.csv"),
      ],
      {
        ...deps([]),
        fetch: (input, init) => {
          const request = new Request(input, init);

          if (new URL(input).pathname === "/api/admin/invitations") {
            invitations++;
            request.headers.set("authorization", "Bearer expired-token");
          }

          return worker.fetch(request);
        },
      }
    );

    expect(result).toBe(1);
    expect(invitations).toBe(1);
  });

  it("writes the link of an invitation whose answer was lost after it was saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-people-lost-invite-"));
    const saved = join(dir, "directory.json");
    const invites = join(dir, "invites.csv");

    writeFileSync(
      saved,
      JSON.stringify({
        users: [
          {
            email: "wren@example.test",
            name: "Wren Hale",
            aliases: ["wren.hale@example.test"],
            suspended: false,
            isAdmin: false,
          },
        ],
        groups: [
          {
            email: "wrens@example.test",
            name: "Wrens",
            description: null,
            aliases: [],
            members: ["wren@example.test"],
            sharedInbox: false,
            membersCanSend: null,
            posting: "members",
          },
        ],
      })
    );

    const log: string[] = [];
    let lost = 0;

    // The invitation is saved, and its answer lost on the way back.
    const losing = {
      ...deps(log),
      fetch: async (input: string, init?: RequestInit) => {
        const response = await worker.fetch(new Request(input, init));

        if (
          init?.method === "POST" &&
          new URL(input).pathname === "/api/admin/invitations" &&
          lost === 0
        ) {
          lost += 1;
          await response.body?.cancel();

          return new Response("Bad gateway", { status: 502 });
        }

        return response;
      },
    };

    const args = [
      "people",
      "--from-directory",
      saved,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      invites,
    ];

    const rejected = {
      ...deps(log),
      fetch: (input: string, init?: RequestInit) =>
        new URL(input).pathname === "/api/admin/invitations"
          ? Promise.resolve(
              Response.json(
                { error: { message: "Invitation rejected" } },
                { status: 422 }
              )
            )
          : worker.fetch(new Request(input, init)),
    };

    expect(await main(args, rejected)).toBe(1);
    expect(
      await env.DB.prepare("SELECT id FROM teams WHERE slug = 'wrens'").first()
    ).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT id FROM mailboxes WHERE local_part = 'wrens'"
      ).first()
    ).toBeNull();
    expect(await main(args, losing), log.join("\n")).toBe(0);
    expect(lost).toBe(1);
    expect(log.at(-1)).toBe("4 changes made, 0 failed.");

    const csv = readFileSync(invites, "utf-8").trim().split("\n");
    expect(csv.slice(1)).toHaveLength(1);
    expect(csv[1]).toMatch(
      /^Wren Hale,wren@example\.test,http:\/\/example\.test\/invite\/[^,]+,/u
    );

    // The link written is the one that works: the lost answer's was replaced.
    const links = await env.DB.prepare(`
      SELECT u.status, count(a.id) AS links FROM users u
      JOIN access_links a ON a.user_id = u.id AND a.consumed_at IS NULL
      WHERE u.name = 'Wren Hale' GROUP BY u.id`).all();

    expect(links.results).toEqual([{ status: "invited", links: 1 }]);

    const wren = await env.DB.prepare(`
      SELECT m.local_part AS local, t.slug AS team FROM mailboxes m
      JOIN users u ON u.id = m.owner_user_id
      LEFT JOIN team_members tm ON tm.user_id = u.id
      LEFT JOIN teams t ON t.id = tm.team_id
      WHERE u.name = 'Wren Hale' ORDER BY m.local_part`).all();

    expect(wren.results).toEqual([
      { local: "wren", team: "wrens" },
      { local: "wren.hale", team: "wrens" },
    ]);
  });

  it("reports unreadable group settings and completes the address on retry", async () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "ow-group-settings-")),
      "directory.json"
    );

    const group = {
      name: "Repairs",
      email: "repairs@example.test",
      aliases: [],
      members: ["admin@example.test"],
      description: null,
      sharedInbox: false,
      membersCanSend: null,
      posting: null,
    };

    const reason = "could not read Google group settings: HTTP 403";
    writeFileSync(
      path,
      JSON.stringify({
        users: [],
        groups: [{ ...group, mailboxReadError: reason }],
      })
    );

    const args = [
      "people",
      "--from-directory",
      path,
      "--workspace",
      origin,
      "--token",
      token,
    ];

    const log: string[] = [];
    expect(await main([...args, "--dry-run"], deps(log))).toBe(1);
    expect(log.at(-1)).toContain(group.email);
    expect(await main(args, deps(log))).toBe(1);
    expect(log).toContain("1 changes made, 1 failed.");
    expect(log.at(-1)).toContain(reason);

    writeFileSync(
      path,
      JSON.stringify({
        users: [],
        groups: [
          {
            ...group,
            sharedInbox: true,
            posting: "anyone",
            membersCanSend: false,
          },
          {
            ...group,
            email: "support@example.test",
            sharedInbox: true,
            posting: "anyone",
            membersCanSend: false,
          },
          {
            ...group,
            email: "all-support@example.test",
            sharedInbox: true,
            members: ["*"],
            posting: "anyone",
            membersCanSend: false,
          },
          {
            ...group,
            email: "news@example.test",
            aliases: ["newsletter@example.test"],
            mailboxSkipReason:
              "Google requires message moderation (MODERATE_NON_MEMBERS)",
          },
        ],
      })
    );
    const preview: string[] = [];
    expect(await main([...args, "--dry-run"], deps(preview))).toBe(0);
    expect(preview).toContain(
      "members  team repairs (team inboxes: read only): add admin@example.test"
    );
    expect(preview).toContain(
      "team     Repairs (support): 1 members (team inboxes: read only)"
    );
    expect(preview).toContain(
      "skip     news@example.test, newsletter@example.test: Google requires message moderation (MODERATE_NON_MEMBERS)"
    );
    expect(preview).toContain(
      "skip     all-support@example.test: an Everyone team cannot have a read-only shared inbox"
    );
    expect(await main(args, deps(log))).toBe(0);
    expect(
      (
        await env.DB.prepare(`
        SELECT m.local_part AS address, a.can_send FROM mailboxes m
        LEFT JOIN mailbox_access a ON a.mailbox_id = m.id
        WHERE m.local_part IN ('repairs','support','all-support','news','newsletter')
        ORDER BY address`).all()
      ).results
    ).toEqual([
      { address: "repairs", can_send: 0 },
      { address: "support", can_send: 0 },
    ]);
  });
});
