import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import type { coreBackupSchema } from "#backup-schema";

import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, useFreshWorkspace, worker } from "./workspace.ts";

/** Mail's part of core.json (`modules.email`): its addresses, put back with people and teams. */

type CoreBackup = z.input<typeof coreBackupSchema>;

type JsonValue = z.input<ReturnType<typeof z.json>>;

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";

function adminPost(path: string, json: JsonValue) {
  return worker.fetch(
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
}

const restoreAnswer = z.looseObject({
  restored: z.record(z.string(), z.union([z.number(), z.boolean()])),
  skipped: z.array(z.string()),
});

async function restore(core: Partial<CoreBackup>) {
  const response = await adminPost("backups/restore", {
    version: 5,
    people: [],
    teams: [],
    modules: {},
    ssoApps: { oidc: [], saml: [] },
    webhooks: [],
    branding: { name: null, logo: null },
    ...core,
  });

  expect(response.status, await response.clone().text()).toBe(200);

  return restoreAnswer.parse(await response.json());
}

const rows = async (query: string) =>
  (await env.DB.prepare(query).all()).results;

const address = (fields: {
  id: string;
  address: string;
  ownerUserId?: string | null;
  teamId?: string | null;
  delivery?: "inbox" | "alias";
  aliasOf?: string | null;
  catchAll?: boolean;
  isPrimary?: boolean;
  displayName?: string;
}) => ({
  ownerUserId: null,
  teamId: null,
  delivery: "inbox",
  aliasOf: null,
  forwardTo: null,
  catchAll: false,
  listPosting: "workspace",
  isPrimary: false,
  displayName: "Address",
  ...fields,
});

beforeAll(async () => {
  adminCookie = await bootstrapAdmin();
});

describe("restoring addresses", () => {
  it("gives a restored person their own and a team its, and webhooks the new ids", async () => {
    const { restored, skipped } = await restore({
      people: [
        {
          id: "usr_robin",
          name: "Robin",
          email: "robin@example.test",
          role: "member",
          status: "active",
          permissions: [],
        },
      ],
      teams: [
        {
          id: "team_desk",
          name: "Desk",
          slug: "desk",
          description: null,
          everyone: false,
          members: [{ userId: "usr_robin", permissions: ["send_mail"] }],
        },
      ],
      modules: {
        email: [
          address({
            id: "mbx_old_robin",
            address: "robin@example.test",
            ownerUserId: "usr_robin",
            isPrimary: true,
            catchAll: true,
            displayName: "Robin R.",
          }),
          address({
            id: "mbx_old_desk",
            address: "desk@example.test",
            teamId: "team_desk",
          }),
          address({
            id: "mbx_old_help",
            address: "help@example.test",
            teamId: "team_desk",
            delivery: "alias",
            aliasOf: "mbx_old_desk",
          }),
        ],
      },
      webhooks: [
        {
          id: "whk_desk",
          name: "Desk hook",
          url: "https://hooks.example.test/desk",
          events: ["email.received"],
          resourceIds: ["mbx_old_desk"],
        },
      ],
    });

    expect(skipped).toEqual([]);
    expect(restored).toMatchObject({ people: 1, teams: 1, addresses: 2 });
    expect(
      await rows(
        "SELECT display_name AS name, catch_all AS catchAll FROM mailboxes WHERE owner_user_id = 'usr_robin' AND is_primary = 1"
      )
    ).toEqual([{ name: "Robin R.", catchAll: 1 }]);

    const desk = await rows(
      "SELECT id FROM mailboxes WHERE local_part = 'desk'"
    );

    const [deskRow] = z.array(z.object({ id: z.string() })).parse(desk);
    expect(deskRow?.id).not.toBe("mbx_old_desk");
    expect(
      await rows(
        "SELECT alias_of AS aliasOf FROM mailboxes WHERE local_part = 'help'"
      )
    ).toEqual([{ aliasOf: deskRow?.id }]);
    expect(
      await rows(
        "SELECT resource_ids FROM webhook_endpoints WHERE id = 'whk_desk'"
      )
    ).toEqual([{ resource_ids: JSON.stringify([deskRow?.id]) }]);
  });

  it("gives the person here nothing of one who left an address that is now an alias", async () => {
    // Kim is here; departed@ is now an alias of Kim's inbox.
    expect(
      (
        await adminPost("invitations", {
          name: "Kim",
          email: "kim@example.test",
        })
      ).status
    ).toBe(201);

    const [kim] = z
      .array(z.object({ id: z.string(), ownerUserId: z.string() }))
      .parse(
        await rows(
          "SELECT id, owner_user_id AS ownerUserId FROM mailboxes WHERE local_part = 'kim'"
        )
      );

    expect(
      (
        await adminPost("mailboxes", {
          address: "departed@example.test",
          displayName: "Departed",
          ownerUserId: kim?.ownerUserId,
          teamId: null,
          delivery: "alias",
          aliasOf: kim?.id,
        })
      ).status
    ).toBe(201);

    const { skipped } = await restore({
      people: [
        {
          id: "usr_departed",
          name: "Departed",
          email: "departed@example.test",
          role: "member",
          status: "active",
          permissions: [],
        },
      ],
      modules: {
        email: [
          address({
            id: "mbx_departed",
            address: "departed@example.test",
            ownerUserId: "usr_departed",
            isPrimary: true,
          }),
          address({
            id: "mbx_departed_private",
            address: "departed-private@example.test",
            ownerUserId: "usr_departed",
          }),
        ],
      },
    });

    expect(skipped).toEqual([
      expect.stringMatching(/^person Departed <departed@example\.test>: /u),
    ]);
    expect(
      await rows("SELECT id FROM users WHERE id = 'usr_departed'")
    ).toEqual([]);
    expect(
      await rows(
        "SELECT id FROM mailboxes WHERE local_part = 'departed-private'"
      )
    ).toEqual([]);
  });
});
