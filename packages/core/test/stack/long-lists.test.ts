import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

// D1 binds at most 100 values a statement; these lists are longer.
useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";
let adminId = "";

const people = Array.from(
  { length: 150 },
  (_, index) => `usr_many_${String(index).padStart(3, "0")}`
);

const teamIds = Array.from(
  { length: 120 },
  (_, index) => `team_many_${String(index).padStart(3, "0")}`
);

function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const headers = new Headers({ cookie: adminCookie, origin });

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

/** That a request gets `status`, with its body for the message. */
async function expectStatus(
  status: number,
  path: string,
  init: { method?: string; json?: unknown }
) {
  const response = await call(path, init);
  expect(response.status, await response.text()).toBe(status);
}

async function count(query: string, ...values: string[]) {
  return required(
    await env.DB.prepare(query)
      .bind(...values)
      .first<{ n: number }>(),
    "a count"
  ).n;
}

// A module that lets members `post` and `edit`, so taking them away is a change.
afterAll(() => hooks.call("modules.recordPeopleHooks", false));

beforeAll(async () => {
  await hooks.call("modules.recordPeopleHooks", true);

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
    await env.DB.prepare("SELECT id FROM users WHERE role = 'admin'").first<{
      id: string;
    }>(),
    "the first administrator exists"
  ).id;

  await env.DB.batch([
    ...people.map((id) =>
      env.DB.prepare(
        "INSERT INTO users (email, id, name, status) VALUES (?1 || '@example.test', ?1, 'Many', 'active')"
      ).bind(id)
    ),
    ...teamIds.map((id) =>
      env.DB.prepare(
        "INSERT INTO teams (id, name, slug, created_by_user_id) VALUES (?, ?, ?, ?)"
      ).bind(id, id, id.replaceAll("_", "-"), adminId)
    ),
  ]);
});

describe("a team with more people than a statement binds", () => {
  it("is created and added to", async () => {
    const created = await call("/api/admin/teams", {
      method: "POST",
      json: {
        name: "Many",
        slug: "many",
        description: null,
        members: people.map((userId) => ({ userId })),
      },
    });

    expect(created.status).toBe(201);

    const { teamId } = z
      .object({ teamId: z.string() })
      .parse(await created.json());

    expect(
      await count(
        "SELECT count(*) AS n FROM team_members WHERE team_id = ?",
        teamId
      )
    ).toBe(people.length);

    const added = required(teamIds[0], "a team");

    await expectStatus(200, `/api/admin/teams/${added}`, {
      method: "PATCH",
      json: {
        members: {
          added: people.map((userId) => ({ userId, permissions: [] })),
        },
      },
    });
    expect(
      await count(
        "SELECT count(*) AS n FROM team_members WHERE team_id = ? AND permissions = '[]'",
        added
      )
    ).toBe(people.length);
  });

  it("is what a person is put on, more teams than a statement binds", async () => {
    const person = required(people.at(-1), "a person");

    await expectStatus(200, `/api/admin/teams/person/${person}`, {
      method: "PATCH",
      json: { add: teamIds, remove: [] },
    });
    // The 120, and the team they were already on.
    expect(
      await count(
        "SELECT count(*) AS n FROM team_members WHERE user_id = ?",
        person
      )
    ).toBe(teamIds.length + 1);
  });
});

describe("a team of more people than one request names", () => {
  it("turns into a team for everyone, leaving no member rows", async () => {
    const crowd = Array.from(
      { length: 600 },
      (_, index) => `usr_crowd_${String(index).padStart(3, "0")}`
    );

    const teamId = "team_crowd";

    await env.DB.batch([
      ...crowd.map((id) =>
        env.DB.prepare(
          "INSERT INTO users (email, id, name, status) VALUES (?1 || '@example.test', ?1, 'Crowd', 'active')"
        ).bind(id)
      ),
      env.DB.prepare(
        "INSERT INTO teams (id, name, slug, created_by_user_id) VALUES (?, 'Crowd', 'crowd', ?)"
      ).bind(teamId, adminId),
      ...crowd.map((id) =>
        env.DB.prepare(
          "INSERT INTO team_members (team_id, user_id) VALUES (?, ?)"
        ).bind(teamId, id)
      ),
    ]);

    await expectStatus(200, `/api/admin/teams/${teamId}`, {
      method: "PATCH",
      json: { everyone: true },
    });
    expect(
      await count(
        "SELECT count(*) AS n FROM team_members WHERE team_id = ?",
        teamId
      )
    ).toBe(0);
  });
});

describe("an app let in by more teams than one insert takes", () => {
  const accessTeams = (length: number) =>
    teamIds.slice(0, length).map((teamId) => ({ teamId }));

  it("saves an OIDC app's teams when created and changed", async () => {
    const input = {
      name: "Many teams",
      clientType: "confidential",
      accessTeams: accessTeams(50),
      redirectUris: ["https://many.example.test/callback"],
      postLogoutRedirectUris: [],
      allowedOrigins: [],
      allowedScopes: ["openid", "email"],
      trusted: true,
      enabled: true,
    };

    const created = await call("/api/admin/oidc-clients", {
      method: "POST",
      json: input,
    });

    expect(created.status).toBe(201);

    const { clientId } = z
      .object({ clientId: z.string() })
      .parse(await created.json());

    const saved = () =>
      count(
        "SELECT count(*) AS n FROM oidc_client_access_teams WHERE client_id = ?",
        clientId
      );

    expect(await saved()).toBe(50);
    await expectStatus(200, `/api/admin/oidc-clients/${clientId}`, {
      method: "PATCH",
      json: { ...input, accessTeams: accessTeams(100) },
    });
    expect(await saved()).toBe(100);
  });

  it("saves a SAML app's teams", async () => {
    const created = await call("/api/admin/saml-applications", {
      method: "POST",
      json: {
        name: "Many teams",
        entityId: "https://many.example.test/saml",
        acsUrl: "https://many.example.test/acs",
        nameIdFormat: "email",
        accessTeams: accessTeams(100),
        emailAttributeName: "email",
        nameAttributeName: "name",
        groupsAttributeName: "groups",
        signResponse: true,
        requireSignedAuthnRequests: false,
        spSigningCertificate: null,
        allowIdpInitiated: true,
        enabled: true,
      },
    });

    expect(created.status, await created.clone().text()).toBe(201);
    expect(
      await count("SELECT count(*) AS n FROM saml_application_access_teams")
    ).toBe(100);
  });
});
