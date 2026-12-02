import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mcpAccessToken } from "@open-workspace/core/testing";
import { main } from "@open-workspace/create/import/cli.ts";

import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const origin = "http://example.test";
const dir = mkdtempSync(join(tmpdir(), "ow-idp-"));
let token = "";

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function deps(log: string[]) {
  return {
    fetch: (input: string, init?: RequestInit) =>
      worker.fetch(new Request(input, init)),
    credentialsPath: null,
    log: (line: string) => log.push(line),
  };
}

beforeAll(async () => {
  token = (
    await mcpAccessToken(await bootstrapAdmin(), {
      scope: "people.read admin.people admin.teams admin.apps",
    })
  ).accessToken;
});

describe("identity imports", () => {
  it("imports a Keycloak realm with nested addressless teams and disabled SSO apps once", async () => {
    const file = join(dir, "realm.json");

    const certificate = readFileSync(
      new URL(
        "../../../core/test/fixtures/saml-certificate.pem",
        import.meta.url
      ),
      "utf-8"
    );

    writeFileSync(
      file,
      JSON.stringify({
        realm: "studio",
        groups: [
          {
            id: "research",
            name: "Research",
            subGroups: [{ id: "design", name: "Design" }],
          },
        ],
        users: [
          {
            username: "lea",
            email: "lea@example.test",
            enabled: true,
            groups: ["/Research/Design"],
          },
        ],
        clients: [
          {
            clientId: "portal",
            name: "Research portal",
            protocol: "openid-connect",
            publicClient: true,
            rootUrl: "https://portal.example.com/app",
            redirectUris: ["/callback"],
            attributes: {
              "post.logout.redirect.uris": "+##/signed-out",
              "backchannel.logout.url": "/logout/notify",
            },
            webOrigins: [
              "https://app.example.com",
              "https://app.example.com/",
              "http://localhost:4200",
              "http://app.example.com",
              "https://app.example.com/path",
              "*",
              "+",
            ],
          },
          {
            clientId: "urn:studio:wiki",
            name: "Studio wiki",
            protocol: "saml",
            adminUrl: "https://wiki.example.com/acs",
          },
          {
            clientId: "urn:studio:docs",
            name: "Research docs",
            protocol: "saml",
            adminUrl: "https://docs.example.com/acs",
            attributes: {
              saml_name_id_format: "persistent",
              "saml.client.signature": "true",
              "saml.signing.certificate": certificate.replaceAll(
                /-----[^-]+-----|\s/gu,
                ""
              ),
            },
          },
        ],
      })
    );

    const args = [
      "idp",
      "keycloak",
      "--file",
      file,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      join(dir, "invites.csv"),
    ];

    const apps = () =>
      env.DB.prepare(`
      SELECT name, enabled, (SELECT count(*) FROM oidc_client_access_teams WHERE client_id = c.id) AS grants FROM oidc_clients c WHERE name = 'Research portal (portal)'
      UNION ALL SELECT name, enabled, (SELECT count(*) FROM saml_application_access_teams WHERE application_id = s.id) AS grants FROM saml_applications s WHERE entity_id IN ('urn:studio:docs', 'urn:studio:wiki')
      ORDER BY name`).all();

    const reads: string[] = [];

    const measured = (log: string[]) => ({
      ...deps(log),
      fetch: (input: string, init?: RequestInit) => {
        if (new URL(input).pathname === "/api/admin/state") reads.push(input);

        return worker.fetch(new Request(input, init));
      },
    });

    const preview: string[] = [];
    expect(
      await main([...args, "--dry-run"], measured(preview)),
      preview.join("\n")
    ).toBe(0);
    expect(reads).toHaveLength(1);
    expect(preview.join("\n")).toContain(
      "https://portal.example.com/app/signed-out"
    );
    expect(preview.join("\n")).toContain(
      "https://portal.example.com/app/logout/notify"
    );
    expect((await apps()).results).toEqual([]);
    const log: string[] = [];
    reads.length = 0;
    expect(await main(args, measured(log)), log.join("\n")).toBe(0);
    expect(await main(args, measured(log)), log.join("\n")).toBe(0);
    expect(reads).toHaveLength(2);
    expect((await apps()).results).toEqual([
      { name: "Research docs", enabled: 0, grants: 0 },
      { name: "Research portal (portal)", enabled: 0, grants: 0 },
      { name: "Studio wiki", enabled: 0, grants: 0 },
    ]);

    for (const output of [preview, log]) {
      const lines = output.join("\n");
      expect(lines).toContain(
        "app: Research docs\n  OpenWorkspace issues new persistent NameIDs"
      );
      expect(lines).toContain(
        "app: Studio wiki\n  Keycloak defaults to the username"
      );
      expect(lines).toContain("OpenWorkspace will send the user's email");
    }

    expect(
      await env.DB.prepare(
        "SELECT name_id_format, require_signed_authn_requests, sp_signing_certificate FROM saml_applications WHERE entity_id = 'urn:studio:docs'"
      ).first()
    ).toEqual({
      name_id_format: "persistent",
      require_signed_authn_requests: 1,
      sp_signing_certificate: certificate,
    });

    expect(
      await env.DB.prepare(
        "SELECT allowed_origins, redirect_uris, post_logout_redirect_uris, backchannel_logout_uri FROM oidc_clients WHERE name = 'Research portal (portal)'"
      ).first()
    ).toEqual({
      allowed_origins: JSON.stringify([
        "https://app.example.com",
        "http://localhost:4200",
        "https://portal.example.com",
      ]),
      redirect_uris: JSON.stringify([
        "https://portal.example.com/app/callback",
      ]),
      post_logout_redirect_uris: JSON.stringify([
        "https://portal.example.com/app/callback",
        "https://portal.example.com/app/signed-out",
      ]),
      backchannel_logout_uri: "https://portal.example.com/app/logout/notify",
    });
    expect(preview.join("\n")).toContain("NameID: persistent");
    expect(preview.join("\n")).toContain(
      "Browser origins: https://app.example.com, http://localhost:4200, https://portal.example.com"
    );
    expect(preview.join("\n")).toContain("review unsupported web origin *");

    const teams = await env.DB.prepare(`
      SELECT t.name, t.slug, m.local_part FROM teams t
      JOIN team_members tm ON tm.team_id = t.id
      JOIN mailboxes member ON member.owner_user_id = tm.user_id
      LEFT JOIN mailboxes m ON m.team_id = t.id
      WHERE member.local_part = 'lea' ORDER BY t.name`).all();

    expect(teams.results).toEqual([
      { name: "Design", slug: "design", local_part: null },
      { name: "Research", slug: "research", local_part: null },
    ]);
  });

  it("imports the directory and valid clients despite a rejected client, then resumes with all links", async () => {
    const file = join(dir, "resume.json");
    const invites = join(dir, "resume.csv");

    const args = [
      "idp",
      "keycloak",
      "--file",
      file,
      "--invites",
      invites,
      "--workspace",
      origin,
      "--token",
      token,
    ];

    const write = (names: string[], count: number, ids = ["alpha", "beta"]) =>
      writeFileSync(
        file,
        JSON.stringify({
          realm: "resume",
          users: names.map((username) => ({
            username,
            email: `${username}@example.test`,
            enabled: true,
          })),
          clients: ids.map((clientId) => ({
            name: "Portal",
            clientId,
            protocol: "openid-connect",
            publicClient: true,
            redirectUris: Array.from(
              { length: clientId === "alpha" ? count : 1 },
              (_, i) => `https://${clientId}.example.test/${i}`
            ),
          })),
        })
      );

    write(["first"], 21);
    const preview: string[] = [];
    expect(await main([...args, "--dry-run"], deps(preview))).toBe(1);
    expect(preview.join("\n")).toContain("first@example.test");
    expect(preview.join("\n")).toContain("Skipped Portal (alpha)");
    const applied: string[] = [];
    expect(await main(args, deps(applied))).toBe(1);
    expect(applied.join("\n")).toContain("Skipped Portal (alpha)");
    expect(
      await env.DB.prepare(
        "SELECT name FROM oidc_clients WHERE name LIKE 'Portal%'"
      )
        .all()
        .then((result) => result.results)
    ).toEqual([{ name: "Portal (beta)" }]);
    expect(
      await env.DB.prepare(
        "SELECT 1 FROM mailboxes WHERE local_part = 'first'"
      ).first()
    ).not.toBeNull();
    write(["first"], 1, ["alpha"]);
    expect(await main(args, deps([]))).toBe(0);
    const original = readFileSync(invites, "utf-8");
    write(["first", "second"], 1);
    // Interrupt persistence after the Worker has already issued the second invitation.
    const normal = deps([]);

    const interrupted = {
      ...normal,
      fetch: async (input: string, init?: RequestInit) => {
        const response = await normal.fetch(input, init);

        if (
          new URL(input).pathname === "/api/admin/invitations" &&
          response.ok
        ) {
          renameSync(invites, `${invites}.saved`);
          mkdirSync(invites);
        }

        return response;
      },
    };

    expect(await main(args, interrupted)).toBe(1);
    rmdirSync(invites);
    renameSync(`${invites}.saved`, invites);
    expect(await main(args, deps([]))).toBe(0);
    const csv = readFileSync(invites, "utf-8");
    expect(csv.startsWith(original)).toBe(true);
    expect(csv.slice(original.length)).toContain("second@example.test");

    const clients = await env.DB.prepare(
      "SELECT name FROM oidc_clients WHERE name LIKE 'Portal%' ORDER BY name"
    ).all();

    expect(clients.results).toEqual([
      { name: "Portal (alpha)" },
      { name: "Portal (beta)" },
    ]);
  });

  it("reads service provider metadata and rejects an IdP descriptor", async () => {
    const file = join(dir, "metadata.xml");

    const entity =
      '<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="urn:acme:portal">';

    const protocol =
      'protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"';

    writeFileSync(
      file,
      `${entity}<IDPSSODescriptor ${protocol}/></EntityDescriptor>`
    );

    const args = [
      "idp",
      "saml",
      "--file",
      file,
      "--workspace",
      origin,
      "--token",
      token,
    ];

    const log: string[] = [];
    expect(await main(args, deps(log))).not.toBe(0);
    writeFileSync(
      file,
      `${entity}<SPSSODescriptor ${protocol}>
      <NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:persistent</NameIDFormat>
      <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://portal.example.com/acs" index="0"/>
      </SPSSODescriptor></EntityDescriptor>`
    );
    expect(await main(args, deps(log)), log.join("\n")).toBe(0);

    const app = await env.DB.prepare(
      "SELECT acs_url, name_id_format, enabled FROM saml_applications WHERE entity_id = 'urn:acme:portal'"
    ).first();

    expect(app).toEqual({
      acs_url: "https://portal.example.com/acs",
      name_id_format: "persistent",
      enabled: 0,
    });
  });

  it("validates all CSV group references before inviting users", async () => {
    const file = join(dir, "directory.csv");

    const args = [
      "idp",
      "csv",
      "--file",
      file,
      "--workspace",
      origin,
      "--token",
      token,
      "--invites",
      join(dir, "csv-invites.csv"),
    ];

    const users = () =>
      env.DB.prepare(
        "SELECT name FROM users WHERE name = 'Lee, Jamie'"
      ).first();

    const rows =
      'type,name,email,groups\ngroup,Authors,,\nuser,"Lee, Jamie",jamie@example.test,';

    writeFileSync(file, `${rows}Missing`);
    const log: string[] = [];
    expect(await main(args, deps(log))).not.toBe(0);
    expect(await users()).toBeNull();
    writeFileSync(file, `${rows}Authors`);
    expect(await main(args, deps(log)), log.join("\n")).toBe(0);
    expect(await users()).toEqual({ name: "Lee, Jamie" });
  });
});
