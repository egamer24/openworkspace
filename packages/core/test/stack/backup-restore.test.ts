import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import type { coreBackupSchema } from "../../shared/backup-schema.ts";
import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import { mcpAccessToken } from "../../testing/mcp-oauth.ts";

/** core.json as `import backup` sends it. */
type BackupInput = z.input<typeof coreBackupSchema>;

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";

const backup = {
  version: 4,
  people: [
    {
      id: "usr_restored_admin",
      name: "Restored admin",
      role: "admin",
      status: "active",
      permissions: [],
    },
    {
      id: "usr_restored_manager",
      name: "Restored manager",
      role: "member",
      status: "active",
      permissions: ["manage_apps"],
    },
  ],
  teams: [],
  addresses: [
    {
      id: "mbx_restored_admin",
      address: "restored-admin@example.test",
      displayName: "Restored admin",
      ownerUserId: "usr_restored_admin",
      teamId: null,
      delivery: "inbox",
      aliasOf: null,
      forwardTo: null,
      catchAll: false,
      listPosting: "members",
      isPrimary: true,
    },
    {
      id: "mbx_restored_manager",
      address: "restored-manager@example.test",
      displayName: "Restored manager",
      ownerUserId: "usr_restored_manager",
      teamId: null,
      delivery: "inbox",
      aliasOf: null,
      forwardTo: null,
      catchAll: false,
      listPosting: "members",
      isPrimary: true,
    },
  ],
  ssoApps: {
    oidc: [
      {
        id: "oidc_restored",
        name: "Restored app",
        clientType: "public",
        redirectUris: ["https://app.example/callback"],
        postLogoutRedirectUris: [],
        backchannelLogoutUri: null,
        allowedOrigins: [],
        allowedScopes: ["openid", "mail.read"],
        trusted: true,
        enabled: true,
        requirePkce: true,
        accessTeams: [],
      },
    ],
    saml: [],
  },
  webhooks: [],
  branding: { name: null, logo: null },
};

async function restore(token: string) {
  const response = await worker.fetch(
    new Request(`${origin}/api/admin/backups/restore`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(backup),
    })
  );

  expect(response.status).toBe(200);
  await response.json();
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
    "bootstrap sets a session cookie"
  );
});

describe("restoring a backup with an app's token", () => {
  it("gives roles and SSO apps back only with admin.access", async () => {
    const { accessToken } = await mcpAccessToken(adminCookie, {
      scope: "admin.workspace admin.people admin.apps",
    });

    await restore(accessToken);

    // Without admin.access: people come back as members, and no app.
    expect(
      await env.DB.prepare(
        "SELECT id, role, permissions FROM users WHERE id LIKE 'usr_restored_%' ORDER BY id"
      ).all()
    ).toMatchObject({
      results: [
        { id: "usr_restored_admin", role: "member", permissions: "[]" },
        { id: "usr_restored_manager", role: "member", permissions: "[]" },
      ],
    });
    expect(
      await env.DB.prepare(
        "SELECT id FROM oidc_clients WHERE id = 'oidc_restored'"
      ).first()
    ).toBeNull();
  });
});

describe("restoring onto a workspace set up again", () => {
  it("gives the administrator who set it up what they had: addresses and teams", async () => {
    const { accessToken } = await mcpAccessToken(adminCookie, {
      scope: "admin.workspace admin.people admin.teams",
    });

    // The backed-up administrator, under their old id, at the address the
    // workspace was set up again with.
    const response = await worker.fetch(
      new Request(`${origin}/api/admin/backups/restore`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          ...backup,
          people: [
            {
              id: "usr_admin_before",
              name: "Admin",
              role: "admin",
              status: "active",
              permissions: [],
            },
          ],
          teams: [
            {
              id: "team_sales_before",
              name: "Sales",
              slug: "sales-before",
              description: null,
              everyone: false,
              members: [{ userId: "usr_admin_before", canSend: true }],
            },
          ],
          addresses: [
            {
              id: "mbx_admin_before",
              address: "admin@example.test",
              displayName: "Admin",
              ownerUserId: "usr_admin_before",
              teamId: null,
              delivery: "inbox",
              aliasOf: null,
              forwardTo: null,
              catchAll: false,
              listPosting: "members",
              isPrimary: true,
            },
            {
              id: "mbx_billing_before",
              address: "billing-before@example.test",
              displayName: "Billing",
              ownerUserId: "usr_admin_before",
              teamId: null,
              delivery: "inbox",
              aliasOf: null,
              forwardTo: null,
              catchAll: false,
              listPosting: "members",
              isPrimary: false,
            },
          ],
          ssoApps: { oidc: [], saml: [] },
        }),
      })
    );

    expect(response.status).toBe(200);
    await response.json();

    const admin = required(
      await env.DB.prepare(
        "SELECT owner_user_id AS id FROM mailboxes WHERE local_part = 'admin' AND is_primary = 1"
      ).first<{ id: string }>(),
      "the administrator has their primary address"
    );

    expect(
      await env.DB.prepare(
        "SELECT owner_user_id AS ownerUserId, is_primary AS isPrimary FROM mailboxes WHERE local_part = 'billing-before'"
      ).first()
    ).toEqual({ ownerUserId: admin.id, isPrimary: 0 });
    expect(
      await env.DB.prepare(
        "SELECT user_id AS userId FROM team_members WHERE team_id = 'team_sales_before'"
      ).all()
    ).toMatchObject({ results: [{ userId: admin.id }] });
    expect(
      await env.DB.prepare(
        "SELECT id FROM users WHERE id = 'usr_admin_before'"
      ).first()
    ).toBeNull();
  });
});

/** Restores `body` with an administrator's session, or an app's token. */
async function restoreAs(
  auth: { cookie: string } | { token: string },
  body: Partial<BackupInput>
) {
  const response = await worker.fetch(
    new Request(`${origin}/api/admin/backups/restore`, {
      method: "POST",
      headers: {
        ...("cookie" in auth
          ? { cookie: auth.cookie, origin }
          : { authorization: `Bearer ${auth.token}` }),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...backup,
        people: [],
        ssoApps: { oidc: [], saml: [] },
        ...body,
      }),
    })
  );

  expect(response.status).toBe(200);

  return z
    .object({ skipped: z.array(z.string()) })
    .parse(await response.json());
}

const rows = async (sql: string) => (await env.DB.prepare(sql).all()).results;

/** What a crafted core.json asks for that the admin API wouldn't give. */
const crafted = {
  teams: [
    {
      id: "team_crafted",
      name: "Pilots",
      slug: "crafted-pilots",
      description: null,
      everyone: false,
      members: [],
    },
  ],
  addresses: [
    {
      id: "mbx_crafted_outside",
      address: "someone@unlisted.example",
      displayName: "Outside",
      ownerUserId: null,
      teamId: "team_crafted",
      delivery: "inbox",
      aliasOf: null,
      forwardTo: null,
      catchAll: false,
      listPosting: "members",
      isPrimary: false,
    },
    {
      id: "mbx_crafted_catch_all",
      address: "anything@secondary.test",
      displayName: "Anything",
      ownerUserId: null,
      teamId: "team_crafted",
      delivery: "forward",
      aliasOf: null,
      forwardTo: ["collector@elsewhere.example"],
      catchAll: true,
      listPosting: "members",
      isPrimary: false,
    },
  ],
  webhooks: [
    {
      id: "whk_crafted",
      name: "Internal probe",
      url: "http://169.254.169.254/latest",
      events: ["user.joined"],
      mailboxIds: [],
    },
  ],
} satisfies Partial<BackupInput>;

describe("restoring a crafted backup", () => {
  it("gives an app with admin.workspace alone no teams, addresses or webhooks", async () => {
    const { accessToken } = await mcpAccessToken(adminCookie, {
      scope: "admin.workspace",
    });

    await restoreAs(
      { token: accessToken },
      {
        ...crafted,
        webhooks: crafted.webhooks.map((webhook) => ({
          ...webhook,
          url: "https://collector.example/hook",
        })),
      }
    );

    expect(
      await rows("SELECT id FROM teams WHERE id = 'team_crafted'")
    ).toEqual([]);
    expect(
      await rows(
        "SELECT id FROM mailboxes WHERE local_part IN ('someone', 'anything')"
      )
    ).toEqual([]);
    expect(
      await rows("SELECT id FROM webhook_endpoints WHERE id = 'whk_crafted'")
    ).toEqual([]);
  });

  it("takes from an administrator only what the admin API would", async () => {
    await restoreAs(
      { cookie: adminCookie },
      {
        ...crafted,
        addresses: [
          ...crafted.addresses,
          {
            id: "mbx_pilots",
            address: "pilots@example.test",
            displayName: "Pilots",
            ownerUserId: null,
            teamId: "team_crafted",
            delivery: "inbox",
            aliasOf: null,
            forwardTo: null,
            catchAll: true,
            listPosting: "members",
            isPrimary: false,
          },
        ],
        webhooks: [
          ...crafted.webhooks,
          {
            id: "whk_fine",
            name: "Collector",
            url: "https://collector.example/hook",
            events: ["user.joined"],
            mailboxIds: [],
          },
        ],
      }
    );

    // The team, its inbox (the domain's catch-all) and the HTTPS webhook
    // (off) come back; an address outside the mail domains, a forward made
    // a catch-all and a webhook to a plain-HTTP address don't.
    expect(
      await rows("SELECT id FROM teams WHERE id = 'team_crafted'")
    ).toEqual([{ id: "team_crafted" }]);
    expect(
      await rows(
        "SELECT local_part, catch_all FROM mailboxes WHERE team_id = 'team_crafted'"
      )
    ).toEqual([{ local_part: "pilots", catch_all: 1 }]);
    expect(
      await rows(
        "SELECT id, enabled FROM webhook_endpoints WHERE id IN ('whk_crafted', 'whk_fine')"
      )
    ).toEqual([{ id: "whk_fine", enabled: 0 }]);
  });
});

/** An administrator's POST to the admin API, answered with its status. */
async function adminPost(path: string, json: Record<string, string | null>) {
  const response = await worker.fetch(
    new Request(`${origin}/api/admin/${path}`, {
      method: "POST",
      headers: {
        cookie: adminCookie,
        origin,
        "content-type": "application/json",
      },
      body: JSON.stringify(json),
    })
  );

  await response.body?.cancel();

  return response.status;
}

describe("restoring someone whose address is now another person's alias", () => {
  it("gives the person here nothing of the one who left", async () => {
    // Robin is here; departed@ is now an alias of Robin's inbox.
    expect(
      await adminPost("invitations", {
        name: "Robin",
        email: "robin@example.test",
      })
    ).toBe(201);

    const robin = required(
      await env.DB.prepare(
        "SELECT id, owner_user_id AS ownerUserId FROM mailboxes WHERE local_part = 'robin'"
      ).first<{ id: string; ownerUserId: string }>(),
      "Robin has a primary address"
    );

    expect(
      await adminPost("mailboxes", {
        address: "departed@example.test",
        displayName: "Departed",
        ownerUserId: robin.ownerUserId,
        teamId: null,
        delivery: "alias",
        aliasOf: robin.id,
      })
    ).toBe(201);

    await restoreAs(
      { cookie: adminCookie },
      {
        people: [
          {
            id: "usr_departed",
            name: "Departed",
            role: "member",
            status: "active",
            permissions: [],
          },
        ],
        teams: [
          {
            id: "team_departed",
            name: "Founders",
            slug: "founders",
            description: null,
            everyone: false,
            members: [{ userId: "usr_departed", canSend: true }],
          },
        ],
        addresses: [
          {
            id: "mbx_departed",
            address: "departed@example.test",
            displayName: "Departed",
            ownerUserId: "usr_departed",
            teamId: null,
            delivery: "inbox",
            aliasOf: null,
            forwardTo: null,
            catchAll: false,
            listPosting: "members",
            isPrimary: true,
          },
          {
            id: "mbx_departed_private",
            address: "departed-private@example.test",
            displayName: "Private",
            ownerUserId: "usr_departed",
            teamId: null,
            delivery: "inbox",
            aliasOf: null,
            forwardTo: null,
            catchAll: false,
            listPosting: "members",
            isPrimary: false,
          },
        ],
        webhooks: [],
      }
    );

    expect(
      await rows(
        "SELECT user_id FROM team_members WHERE team_id = 'team_departed'"
      )
    ).toEqual([]);
    expect(
      await rows(
        "SELECT id FROM mailboxes WHERE local_part = 'departed-private'"
      )
    ).toEqual([]);
  });
});

it("reports the SSO app needing Email while restoring the other app", async () => {
  const app = required(backup.ssoApps.oidc[0], "source app");

  const { skipped } = await restoreAs(
    { cookie: adminCookie },
    {
      addresses: [],
      ssoApps: {
        oidc: [
          {
            ...app,
            clientType: "public",
            id: "oidc_needs_email",
            name: "Mail reader",
          },
          {
            ...app,
            clientType: "public",
            id: "oidc_basic",
            allowedScopes: ["openid"],
          },
        ],
        saml: [],
      },
    }
  );

  expect(skipped).toEqual(["SSO app Mail reader: Unknown scope mail.read"]);
  expect(
    await rows(
      "SELECT id FROM oidc_clients WHERE id IN ('oidc_needs_email', 'oidc_basic')"
    )
  ).toEqual([{ id: "oidc_basic" }]);
});

it("restores the complete team and its SSO assignment after its member is available", async () => {
  const person = "usr_restore_delayed";
  const teamId = "team_restore_delayed";
  const appId = "oidc_restore_delayed";

  const snapshot = {
    people: [
      {
        id: person,
        name: "Delayed member",
        role: "member",
        status: "active",
        permissions: [],
      },
    ],
    teams: [
      {
        id: teamId,
        name: "Dispatch",
        slug: "dispatch",
        description: null,
        everyone: false,
        members: [{ userId: person, canSend: true }],
      },
    ],
    addresses: [
      {
        id: "mbx_restore_delayed",
        address: "delayed@example.test",
        displayName: "Delayed",
        ownerUserId: person,
        teamId: null,
        delivery: "inbox",
        aliasOf: null,
        forwardTo: null,
        catchAll: false,
        isPrimary: true,
        listPosting: "members",
      },
    ],
    ssoApps: {
      oidc: [
        {
          ...required(backup.ssoApps.oidc[0], "source app"),
          clientType: "public",
          id: appId,
          allowedScopes: ["openid"],
          accessTeams: [{ teamId, sentAs: null }],
        },
      ],
      saml: [],
    },
  } satisfies Partial<BackupInput>;

  const { accessToken } = await mcpAccessToken(adminCookie, {
    scope: "admin.workspace admin.teams admin.apps admin.access",
  });

  const first = await restoreAs({ token: accessToken }, snapshot);
  expect(first.skipped.join(" ")).toContain("team dispatch");
  expect(
    await rows("SELECT id FROM teams WHERE id = 'team_restore_delayed'")
  ).toEqual([]);
  expect(
    await rows("SELECT id FROM oidc_clients WHERE id = 'oidc_restore_delayed'")
  ).toEqual([]);

  const second = await restoreAs({ cookie: adminCookie }, snapshot);
  expect(second.skipped).toEqual([]);
  expect(
    await rows(
      "SELECT user_id, can_send FROM team_members WHERE team_id = 'team_restore_delayed'"
    )
  ).toEqual([{ user_id: person, can_send: 1 }]);
  expect(
    await rows("SELECT id FROM oidc_clients WHERE id = 'oidc_restore_delayed'")
  ).toEqual([{ id: appId }]);
  expect(
    await rows(
      "SELECT team_id FROM oidc_client_access_teams WHERE client_id = 'oidc_restore_delayed'"
    )
  ).toEqual([{ team_id: teamId }]);
});

describe("restoring a team larger than the editor takes at once", () => {
  it("brings back every member", async () => {
    const ids = Array.from(
      { length: 520 },
      (_, index) => `usr_crowd_${String(index).padStart(3, "0")}`
    );

    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare(
          "INSERT INTO users (id, name, status) VALUES (?, 'Crowd', 'active')"
        ).bind(id)
      )
    );

    const { skipped } = await restoreAs(
      { cookie: adminCookie },
      {
        teams: [
          {
            id: "team_crowd",
            name: "Crowd",
            slug: "crowd",
            description: null,
            everyone: false,
            members: ids.map((userId) => ({ userId, canSend: false })),
          },
        ],
        addresses: [],
        webhooks: [],
      }
    );

    expect(skipped).toEqual([]);
    expect(
      await rows(
        "SELECT count(*) AS n FROM team_members WHERE team_id = 'team_crowd'"
      )
    ).toEqual([{ n: 520 }]);
  });
});

describe("restoring someone whose primary address the workspace won't take", () => {
  it("leaves no person without an address, and says so each time", async () => {
    const outsider = {
      people: [
        {
          id: "usr_outsider",
          name: "Outsider",
          role: "member" as const,
          status: "active" as const,
          permissions: [],
        },
      ],
      addresses: [
        {
          id: "mbx_outsider",
          address: "outsider@unlisted.example",
          displayName: "Outsider",
          ownerUserId: "usr_outsider",
          teamId: null,
          delivery: "inbox" as const,
          aliasOf: null,
          forwardTo: null,
          catchAll: false,
          listPosting: "members" as const,
          isPrimary: true,
        },
      ],
      webhooks: [],
    };

    for (const run of ["first", "again"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
      const { skipped } = await restoreAs({ cookie: adminCookie }, outsider);

      expect(skipped, run).toEqual([
        expect.stringMatching(
          /^person Outsider <outsider@unlisted\.example>: /u
        ),
      ]);
      expect(
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        await rows("SELECT id FROM users WHERE id = 'usr_outsider'")
      ).toEqual([]);
    }
  });
});

it("reports a webhook that could not be restored at the endpoint limit", async () => {
  const webhook = {
    id: "whk_over_limit",
    name: "Accounting",
    url: "https://accounting.example/hook",
    events: ["user.joined"],
    mailboxIds: [],
  };

  const auth = { cookie: adminCookie };
  await restoreAs(auth, {
    addresses: [],
    webhooks: Array.from({ length: 20 }, (_, i) => ({
      ...webhook,
      id: `whk_fill_${i}`,
      name: `Endpoint ${i}`,
    })),
  });

  const result = await restoreAs(auth, { addresses: [], webhooks: [webhook] });
  expect(result.skipped).toEqual([
    "webhook Accounting: An account can have at most 20 webhook endpoints",
  ]);
});
