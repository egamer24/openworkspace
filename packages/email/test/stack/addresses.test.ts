import { beforeAll, describe, expect, it } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { internet } from "@open-workspace/core/testing";
import { z } from "zod";

import type {
  createMailboxSchema,
  updateMailboxSchema,
} from "../../worker/admin/address-schemas.ts";
import { sessionCookie } from "./cookies.ts";
import { pollUntil } from "./poll.ts";
import { env, useFreshWorkspace, worker } from "./workspace.ts";

/**
 * Addresses as the mail module keeps them: a person's (the primary one is
 * what they sign in with) and a team's, each with how it delivers, and the
 * `mailbox.*` webhooks that announce them.
 */

useFreshWorkspace();

const origin = "http://example.test";
const HOOK_URL = "https://hooks.example.test/addresses";
let adminCookie = "";
let adminId = "";
let samId = "";
let samPrimaryId = "";
let otherPrimaryId = "";
let teamId = "";

function call(
  cookie: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
) {
  const headers = new Headers({ cookie, origin });

  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
  }

  return worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );
}

const created = z.object({ mailboxId: z.string() });

const failure = z.looseObject({
  error: z.looseObject({ message: z.string() }).optional(),
});

/** Creates an address; its id, or the refusal's status and message. */
async function create(
  json: Omit<z.input<typeof createMailboxSchema>, "listPosting">,
  cookie = adminCookie
) {
  const response = await call(cookie, "/api/admin/mailboxes", {
    method: "POST",
    json: { listPosting: "workspace", ...json },
  });

  const body: unknown = await response.json();

  return response.status === 201
    ? { status: 201, id: created.parse(body).mailboxId, message: "" }
    : {
        status: response.status,
        id: "",
        message: failure.parse(body).error?.message ?? "",
      };
}

async function update(id: string, json: z.input<typeof updateMailboxSchema>) {
  const response = await call(adminCookie, `/api/admin/mailboxes/${id}`, {
    method: "PATCH",
    json,
  });

  await response.body?.cancel();

  return response.status;
}

async function invite(name: string, email: string, permissions: string[] = []) {
  const response = await call(adminCookie, "/api/admin/invitations", {
    method: "POST",
    json: { name, email },
  });

  expect(response.status).toBe(201);

  const { accessLink } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(await response.json());

  await env.DB.prepare(
    "UPDATE users SET status = 'active', permissions = ? WHERE id = ?"
  )
    .bind(JSON.stringify(permissions), accessLink.userId)
    .run();

  return accessLink.userId;
}

async function signIn(userId: string) {
  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId }),
    })
  );

  expect(login.status).toBe(200);
  await login.json();

  return sessionCookie(login);
}

async function primaryOf(userId: string) {
  const row = await env.DB.prepare(
    "SELECT id FROM mailboxes WHERE owner_user_id = ? AND is_primary = 1"
  )
    .bind(userId)
    .first<{ id: string }>();

  return required(row, "an invited person has a primary mailbox").id;
}

async function exists(id: string) {
  return Boolean(
    await env.DB.prepare("SELECT id FROM mailboxes WHERE id = ?")
      .bind(id)
      .first()
  );
}

const announcement = z.object({ event: z.string(), mailbox: z.string() });

/** The `mailbox.*` webhooks queued since the last call, as "event id". */
async function takeAnnouncements() {
  // In one statement: a delivery written between a read and a delete would be lost.
  const { results } = await env.DB.prepare(
    "DELETE FROM webhook_deliveries RETURNING event_type AS event, json_extract(source, '$.data.mailbox.id') AS mailbox"
  ).all();

  return z
    .array(announcement)
    .parse(results)
    .map((row) => `${row.event} ${row.mailbox}`);
}

/** Waits until every one of `expected` was announced (the webhooks queue runs on its own). */
async function announced(expected: string[]) {
  const seen = new Set<string>();

  await pollUntil(
    async () => {
      for (const entry of await takeAnnouncements()) seen.add(entry);

      return expected.every((entry) => seen.has(entry));
    },
    { failure: `not announced: ${expected.join(", ")}` }
  );

  return [...seen];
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
  await bootstrap.json();

  adminId = required(
    await env.DB.prepare("SELECT id FROM users").first<{ id: string }>(),
    "bootstrap created the administrator"
  ).id;

  // Every address change is announced to this endpoint.
  internet.handle((request) =>
    request.url === HOOK_URL ? new Response(null, { status: 204 }) : undefined
  );

  const hook = await call(adminCookie, "/api/admin/webhooks", {
    method: "POST",
    json: {
      name: "Addresses",
      url: HOOK_URL,
      events: ["mailbox.created", "mailbox.updated", "mailbox.deleted"],
      enabled: true,
    },
  });

  expect(hook.status).toBe(201);
  await hook.body?.cancel();

  samId = await invite("Sam", "sam@example.test");
  samPrimaryId = await primaryOf(samId);
  otherPrimaryId = await primaryOf(await invite("Kim", "kim@example.test"));

  const team = await call(adminCookie, "/api/admin/teams", {
    method: "POST",
    json: {
      name: "Support",
      slug: "support",
      description: null,
      everyone: false,
      members: [],
    },
  });

  expect(team.status).toBe(201);
  teamId = z.object({ teamId: z.string() }).parse(await team.json()).teamId;
  await announced([`mailbox.created ${otherPrimaryId}`]);
});

describe("a person", () => {
  it("gets a personal mailbox at the address they sign in with", async () => {
    const lee = await invite("Lee", "Lee@Example.test");
    const primary = await primaryOf(lee);

    expect(
      await env.DB.prepare(
        "SELECT users.email, mailboxes.local_part || '@' || mailboxes.domain AS address, mailboxes.display_name AS name FROM users JOIN mailboxes ON mailboxes.owner_user_id = users.id WHERE users.id = ?"
      )
        .bind(lee)
        .first()
    ).toEqual({
      email: "lee@example.test",
      address: "lee@example.test",
      name: "Lee",
    });

    await announced([`mailbox.created ${primary}`]);
  });

  it("isn't invited at an address a team has, and nothing is left of them", async () => {
    const desk = await create({
      address: "desk@example.test",
      displayName: "Desk",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
    });

    expect(desk.status).toBe(201);

    const response = await call(adminCookie, "/api/admin/invitations", {
      method: "POST",
      json: { name: "Desk", email: "desk@example.test" },
    });

    expect(response.status).toBe(409);
    await response.body?.cancel();
    expect(
      await env.DB.prepare(
        "SELECT id FROM users WHERE email = 'desk@example.test'"
      ).first()
    ).toBeNull();
  });

  it("renamed by an administrator renames their personal mailbox", async () => {
    const renamed = await call(adminCookie, `/api/admin/users/${samId}`, {
      method: "PATCH",
      json: { name: "Samantha" },
    });

    expect(renamed.status).toBe(200);
    await renamed.body?.cancel();
    expect(
      await env.DB.prepare("SELECT display_name FROM mailboxes WHERE id = ?")
        .bind(samPrimaryId)
        .first("display_name")
    ).toBe("Samantha");
    await announced([`mailbox.updated ${samPrimaryId}`]);
  });

  it("signs in as the primary address an administrator picks", async () => {
    const other = await create({
      address: "sam@secondary.test",
      displayName: "Sam",
      ownerUserId: samId,
      teamId: null,
      delivery: "inbox",
    });

    const promote = (id: string) =>
      call(adminCookie, `/api/admin/mailboxes/${id}/primary`, {
        method: "POST",
      });

    expect((await promote(other.id)).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT email FROM users WHERE id = ?")
        .bind(samId)
        .first("email")
    ).toBe("sam@secondary.test");

    expect((await promote(samPrimaryId)).status).toBe(200);
    expect(
      (
        await call(adminCookie, `/api/admin/mailboxes/${other.id}`, {
          method: "DELETE",
        })
      ).status
    ).toBe(200);
  });

  it("without a primary, signs in as the first mailbox they are given", async () => {
    const lee = await invite("Noor", "noor@example.test");

    await env.DB.prepare("DELETE FROM mailboxes WHERE owner_user_id = ?")
      .bind(lee)
      .run();

    // Their sign-in stays theirs, mailbox or not.
    const taken = await create({
      address: "noor@example.test",
      displayName: "Desk",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
    });

    expect(taken.status).toBe(409);

    const first = await create({
      address: "noor.ali@example.test",
      displayName: "Noor",
      ownerUserId: lee,
      teamId: null,
      delivery: "inbox",
    });

    expect(first.status).toBe(201);
    expect(await primaryOf(lee)).toBe(first.id);
    expect(
      await env.DB.prepare("SELECT email FROM users WHERE id = ?")
        .bind(lee)
        .first("email")
    ).toBe("noor.ali@example.test");
  });
});

describe("a person's extra addresses", () => {
  it("can be an alias of their own mailbox only", async () => {
    const alias = await create({
      address: "billing@example.test",
      displayName: "Billing",
      ownerUserId: samId,
      teamId: null,
      delivery: "alias",
      aliasOf: samPrimaryId,
    });

    expect(alias.status).toBe(201);
    await announced([`mailbox.created ${alias.id}`]);

    const elsewhere = await create({
      address: "kims@example.test",
      displayName: "Kim's",
      ownerUserId: samId,
      teamId: null,
      delivery: "alias",
      aliasOf: otherPrimaryId,
    });

    expect(elsewhere.status).toBe(400);

    // An alias of an alias would hide where mail goes.
    expect(
      (
        await create({
          address: "billing2@example.test",
          displayName: "Billing",
          ownerUserId: samId,
          teamId: null,
          delivery: "alias",
          aliasOf: alias.id,
        })
      ).status
    ).toBe(400);

    // Nor is an alias anyone's primary.
    const promote = await call(
      adminCookie,
      `/api/admin/mailboxes/${alias.id}/primary`,
      { method: "POST" }
    );

    expect(promote.status).toBe(400);
    await promote.body?.cancel();
  });

  it("can forward to outside addresses, never the workspace's", async () => {
    expect(
      await create({
        address: "out@example.test",
        displayName: "Out",
        ownerUserId: samId,
        teamId: null,
        delivery: "forward",
        forwardTo: ["sam@secondary.test"],
      })
    ).toMatchObject({
      status: 400,
      message: "Forward to addresses outside the workspace",
    });

    const forward = await create({
      address: "out@example.test",
      displayName: "Out",
      ownerUserId: samId,
      teamId: null,
      delivery: "forward",
      forwardTo: ["Sam@Home.test", "sam@home.test"],
    });

    expect(forward.status).toBe(201);
    expect(
      JSON.parse(
        required(
          await env.DB.prepare("SELECT forward_to FROM mailboxes WHERE id = ?")
            .bind(forward.id)
            .first<string>("forward_to"),
          "saved"
        )
      )
    ).toEqual(["sam@home.test"]);
  });

  it("keeps the primary a mailbox, and isn't a mailing list", async () => {
    expect(
      await update(samPrimaryId, {
        displayName: "Sam",
        delivery: "forward",
        forwardTo: ["sam@home.test"],
      })
    ).toBe(400);

    expect(
      (
        await create({
          address: "news@example.test",
          displayName: "News",
          ownerUserId: samId,
          teamId: null,
          delivery: "list",
        })
      ).status
    ).toBe(400);
  });

  it("needs manage_people, not manage_teams", async () => {
    const manager = await signIn(
      await invite("Manager", "manager@example.test", ["manage_teams"])
    );

    expect(
      (
        await create(
          {
            address: "sneaky@example.test",
            displayName: "Sneaky",
            ownerUserId: samId,
            teamId: null,
            delivery: "forward",
            forwardTo: ["thief@outside.test"],
          },
          manager
        )
      ).status
    ).toBe(403);
  });

  it("are a person's to manage only for whoever may act on them", async () => {
    const managerId = await invite("People", "people@example.test", [
      "manage_people",
    ]);

    const peer = await invite("Peer", "peer@example.test", ["manage_people"]);

    const stronger = await invite("Stronger", "stronger@example.test", [
      "manage_people",
      "manage_apps",
    ]);

    const manager = await signIn(managerId);

    const alias = (ownerUserId: string, address: string) =>
      create(
        { address, displayName: "Alias", ownerUserId, teamId: null },
        manager
      );

    expect((await alias(stronger, "stronger.alias@example.test")).status).toBe(
      403
    );
    expect((await alias(adminId, "admin.alias@example.test")).status).toBe(403);
    expect((await alias(peer, "peer.alias@example.test")).status).toBe(201);
  });
});

describe("the catch-all", () => {
  it("is one mailbox per domain", async () => {
    const inbox = await create({
      address: "support@example.test",
      displayName: "Support",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
      catchAll: true,
    });

    expect(inbox.status).toBe(201);

    expect(
      await create({
        address: "help@example.test",
        displayName: "Help",
        ownerUserId: null,
        teamId,
        delivery: "inbox",
        catchAll: true,
      })
    ).toMatchObject({
      status: 400,
      message: "Another address is the catch-all for example.test",
    });

    // Another domain has its own.
    expect(
      (
        await create({
          address: "support@secondary.test",
          displayName: "Support",
          ownerUserId: null,
          teamId,
          delivery: "inbox",
          catchAll: true,
        })
      ).status
    ).toBe(201);

    // A person's mailbox can be one too, once the shared inbox lets go.
    expect(
      await update(samPrimaryId, { displayName: "Sam", catchAll: true })
    ).toBe(400);
    expect(
      await update(inbox.id, { displayName: "Support", catchAll: false })
    ).toBe(200);
    expect(
      await update(samPrimaryId, { displayName: "Sam", catchAll: true })
    ).toBe(200);
    expect(
      await update(samPrimaryId, { displayName: "Sam", catchAll: false })
    ).toBe(200);
  });

  it("is only an address with its own mailbox", async () => {
    expect(
      (
        await create({
          address: "lists@example.test",
          displayName: "Lists",
          ownerUserId: null,
          teamId,
          delivery: "list",
          catchAll: true,
        })
      ).status
    ).toBe(400);
  });
});

describe("a team's addresses", () => {
  it("move to another team with their aliases", async () => {
    const other = await call(adminCookie, "/api/admin/teams", {
      method: "POST",
      json: {
        name: "Billing",
        slug: "billing",
        description: null,
        everyone: false,
        members: [],
      },
    });

    expect(other.status).toBe(201);

    const otherTeamId = z
      .object({ teamId: z.string() })
      .parse(await other.json()).teamId;

    const inbox = await create({
      address: "invoices@example.test",
      displayName: "Invoices",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
    });

    const alias = await create({
      address: "bills@example.test",
      displayName: "Bills",
      ownerUserId: null,
      teamId,
      delivery: "alias",
      aliasOf: inbox.id,
    });

    expect([inbox.status, alias.status]).toEqual([201, 201]);
    expect(
      await update(inbox.id, { displayName: "Invoices", teamId: otherTeamId })
    ).toBe(200);

    const { results } = await env.DB.prepare(
      "SELECT team_id FROM mailboxes WHERE id IN (?, ?)"
    )
      .bind(inbox.id, alias.id)
      .all<{ team_id: string }>();

    expect(results.map((row) => row.team_id)).toEqual([
      otherTeamId,
      otherTeamId,
    ]);

    // A team that still has addresses stays.
    const refused = await call(adminCookie, `/api/admin/teams/${otherTeamId}`, {
      method: "DELETE",
    });

    expect(refused.status).toBe(409);
    await refused.body?.cancel();
  });

  it("are deleted with their aliases first, each announced", async () => {
    const inbox = await create({
      address: "sales@example.test",
      displayName: "Sales",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
    });

    const alias = await create({
      address: "deals@example.test",
      displayName: "Deals",
      ownerUserId: null,
      teamId,
      delivery: "alias",
      aliasOf: inbox.id,
    });

    expect([inbox.status, alias.status]).toEqual([201, 201]);

    // An address that aliases point to keeps its own mailbox.
    expect(
      await update(inbox.id, {
        displayName: "Sales",
        delivery: "forward",
        forwardTo: ["sales@outside.test"],
      })
    ).toBe(409);

    await takeAnnouncements();

    const response = await call(
      adminCookie,
      `/api/admin/mailboxes/${inbox.id}`,
      { method: "DELETE" }
    );

    expect(response.status).toBe(200);
    await response.body?.cancel();
    expect([await exists(inbox.id), await exists(alias.id)]).toEqual([
      false,
      false,
    ]);
    await announced([
      `mailbox.deleted ${alias.id}`,
      `mailbox.deleted ${inbox.id}`,
    ]);
  });

  it("are announced when the team's members change, Everyone included", async () => {
    const team = await call(adminCookie, "/api/admin/teams", {
      method: "POST",
      json: {
        name: "Desk",
        slug: "everyone-desk",
        description: null,
        members: [],
      },
    });

    const { teamId: id } = z
      .object({ teamId: z.string() })
      .parse(await team.json());

    const inbox = await create({
      address: "everyone-desk@example.test",
      displayName: "Desk",
      ownerUserId: null,
      teamId: id,
    });

    expect(inbox.status).toBe(201);
    await announced([`mailbox.created ${inbox.id}`]);

    for (const everyone of [true, false]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one switch after the other
      const response = await call(adminCookie, `/api/admin/teams/${id}`, {
        method: "PATCH",
        json: { everyone },
      });

      expect(response.status).toBe(200);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await response.body?.cancel();
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await announced([`mailbox.updated ${inbox.id}`]);
    }
  });

  it("are announced when a member is disabled, with that member's own", async () => {
    const kai = await invite("Kai", "kai@example.test");
    const kaiPrimary = await primaryOf(kai);

    const team = await call(adminCookie, `/api/admin/teams/${teamId}`, {
      method: "PATCH",
      json: { members: { added: [{ userId: kai }] } },
    });

    expect(team.status).toBe(200);
    await team.body?.cancel();

    const inbox = await create({
      address: "kai-desk@example.test",
      displayName: "Desk",
      ownerUserId: null,
      teamId,
      delivery: "inbox",
    });

    await announced([`mailbox.created ${inbox.id}`]);

    const disabled = await call(adminCookie, `/api/admin/users/${kai}`, {
      method: "PATCH",
      json: { status: "disabled" },
    });

    expect(disabled.status).toBe(200);
    await disabled.body?.cancel();
    await announced([
      `mailbox.updated ${inbox.id}`,
      `mailbox.updated ${kaiPrimary}`,
    ]);
  });

  it("change only what a PATCH sends: the name stays without one", async () => {
    const list = await create({
      address: "announcements@example.test",
      displayName: "Announcements",
      ownerUserId: null,
      teamId,
      delivery: "list",
    });

    expect(list.status).toBe(201);
    expect(await update(list.id, { listPosting: "members" })).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT display_name, list_posting FROM mailboxes WHERE id = ?"
      )
        .bind(list.id)
        .first()
    ).toEqual({ display_name: "Announcements", list_posting: "members" });
  });
});

describe("the address list", () => {
  it("names domains the config dropped, whose addresses keep working", async () => {
    const listed = z.object({
      domains: z.array(z.string()),
      unlistedDomains: z.array(z.string()),
      mailboxes: z.array(z.looseObject({ id: z.string(), kind: z.string() })),
    });

    const before = listed.parse(
      await (await call(adminCookie, "/api/admin/mailboxes")).json()
    );

    expect(before).toMatchObject({
      domains: ["example.test", "secondary.test"],
      unlistedDomains: [],
    });
    expect(before.mailboxes.map((mailbox) => mailbox.id)).toContain(
      samPrimaryId
    );

    await env.DB.prepare(
      "INSERT INTO mailboxes (id, local_part, domain, display_name, team_id, created_by_user_id) VALUES ('mbx_removed_domain', 'old', 'removed.test', 'Old', ?, ?)"
    )
      .bind(teamId, adminId)
      .run();

    const after = listed.parse(
      await (await call(adminCookie, "/api/admin/mailboxes")).json()
    );

    expect(after.unlistedDomains).toEqual(["removed.test"]);
    // No new one goes there.
    expect(
      (
        await create({
          address: "new@removed.test",
          displayName: "New",
          ownerUserId: null,
          teamId,
          delivery: "inbox",
        })
      ).status
    ).toBe(400);

    await env.DB.prepare(
      "DELETE FROM mailboxes WHERE id = 'mbx_removed_domain'"
    ).run();
  });
});
