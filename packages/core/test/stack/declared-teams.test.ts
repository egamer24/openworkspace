import { afterEach, describe, expect, it } from "bun:test";

import { required } from "../../shared/invariant.ts";
import type { DeclaredSsoApp } from "../../shared/sso-declarations.ts";
import type { DeclaredTeam } from "../../shared/team-declarations.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";
import { applyDeclarations } from "./deploy.ts";

useFreshWorkspace();

const origin = "http://example.test";

function declareTeams(teams: DeclaredTeam[]) {
  return hooks.call("sso.declareTeams", JSON.stringify(teams));
}

function declareApps(apps: DeclaredSsoApp[]) {
  return hooks.call("sso.declareApps", JSON.stringify(apps));
}

const admins: DeclaredTeam = {
  name: "Stripe admins",
  slug: "stripe-admins",
  description: "Sign in to Stripe as Administrator.",
};

const stripe: DeclaredSsoApp = {
  protocol: "saml",
  id: `sapp_${"c".repeat(32)}`,
  name: "Stripe",
  entityId: "https://dashboard.stripe.com/saml/metadata",
  acsUrl: "https://dashboard.stripe.com/login/saml/consume",
  nameIdFormat: "email",
  emailAttributeName: "email",
  nameAttributeName: "name",
  firstNameAttributeName: null,
  lastNameAttributeName: null,
  groupsAttributeName: "Stripe-Role-acct_test",
  signResponse: true,
  allowIdpInitiated: true,
  requireSignedAuthnRequests: false,
  spSigningCertificate: null,
  access: { teams: { "stripe-admins": "admin" } },
  provisioning: null,
};

const teamRow = (slug: string) =>
  env.DB.prepare(
    "SELECT id, name, description, managed_by FROM teams WHERE slug = ?"
  )
    .bind(slug)
    .first<{
      id: string;
      name: string;
      description: string | null;
      managed_by: string | null;
    }>();

async function adminCookie() {
  const response = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Dee Clare", email: "dee@example.test" }),
    })
  );

  return required(
    response.headers.get("set-cookie")?.split(";", 1)[0],
    `bootstrap set no cookie (${response.status})`
  );
}

type TeamChange = {
  name?: string;
  slug?: string;
  description?: string | null;
  members?: { added: { userId: string }[]; removed: string[] };
};

function admin(
  cookie: string,
  path: string,
  method: string,
  json?: TeamChange
) {
  return worker.fetch(
    new Request(`${origin}${path}`, {
      method,
      headers: { cookie, origin, "content-type": "application/json" },
      body: json === undefined ? undefined : JSON.stringify(json),
    })
  );
}

describe("teams declared in alchemy.run.ts", () => {
  afterEach(async () => {
    await declareApps([]);
    await declareTeams([]);
  });

  it("are created by the deploy before the apps that name them, and only their people change here", async () => {
    await declareTeams([admins]);
    await declareApps([stripe]);

    // No administrator yet: nothing applies, and the deploy doesn't fail.
    expect(await applyDeclarations()).toMatchObject({
      teams: { status: "waiting" },
      apps: { status: "waiting" },
    });
    expect(await teamRow("stripe-admins")).toBeNull();

    // The first administrator's sign-up applies them.
    const cookie = await adminCookie();
    const team = required(await teamRow("stripe-admins"), "the team applied");

    expect(team).toMatchObject({
      name: "Stripe admins",
      description: "Sign in to Stripe as Administrator.",
      managed_by: "deployment",
    });

    // In one deploy the team exists before the app that names it.
    expect(await applyDeclarations()).toMatchObject({
      teams: { status: "applied", problems: [] },
      apps: { status: "applied", problems: [] },
    });
    expect(
      await env.DB.prepare(
        "SELECT sent_as FROM saml_application_access_teams WHERE application_id = ? AND team_id = ?"
      )
        .bind(stripe.id, team.id)
        .first("sent_as")
    ).toBe("admin");

    // Its name, handle and description are the code's; its people, here.
    for (const change of [
      { name: "Renamed" },
      { slug: "renamed" },
      { description: null },
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal after the other
      const refused = await admin(
        cookie,
        `/api/admin/teams/${team.id}`,
        "PATCH",
        change
      );

      expect(refused.status).toBe(409);
      // oxlint-disable-next-line eslint/no-await-in-loop -- see above
      await refused.body?.cancel();
    }

    const deleted = await admin(
      cookie,
      `/api/admin/teams/${team.id}`,
      "DELETE"
    );

    expect(deleted.status).toBe(409);
    await deleted.body?.cancel();

    const adminId = required(
      await env.DB.prepare("SELECT id FROM users LIMIT 1").first<string>("id"),
      "the administrator"
    );

    const joined = await admin(cookie, `/api/admin/teams/${team.id}`, "PATCH", {
      name: "Stripe admins",
      members: { added: [{ userId: adminId }], removed: [] },
    });

    expect(joined.status).toBe(200);
    await joined.body?.cancel();

    // A new description is the code's to give.
    await declareTeams([{ ...admins, description: "Administrators" }]);
    await applyDeclarations();
    expect(await teamRow("stripe-admins")).toMatchObject({
      id: team.id,
      description: "Administrators",
    });

    // Taken out of the code, it stays, with its people, managed here now.
    await declareApps([]);
    await declareTeams([]);
    await applyDeclarations();
    expect(await teamRow("stripe-admins")).toMatchObject({
      id: team.id,
      managed_by: null,
    });
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM team_members WHERE team_id = ?"
      )
        .bind(team.id)
        .first("n")
    ).toBe(1);

    // Declared again, the team with the handle is taken over, not doubled.
    await declareTeams([admins]);
    await applyDeclarations();
    expect(await teamRow("stripe-admins")).toMatchObject({
      id: team.id,
      description: "Sign in to Stripe as Administrator.",
      managed_by: "deployment",
    });
  });
});
