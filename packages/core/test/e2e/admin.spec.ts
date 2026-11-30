import { expect, test } from "playwright/test";
import { z } from "zod";

import { required } from "../../shared/invariant.ts";

test("admin can edit an existing user and create recovery", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("link", { name: "Administration" }).click();
  await page.getByRole("link", { name: "People" }).click();
  await expect(
    page.getByRole("button", { name: "Invite person" })
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Invite person" })).toHaveCount(
    0
  );
  await expect(page.getByRole("link", { name: "Mailboxes" })).toHaveCount(0);
  await page.getByRole("link", { name: "Teams" }).click();
  await page.getByRole("button", { name: /Customer care/u }).click();
  await expect(page.getByText("support@demo.example")).toBeVisible();
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("link", { name: "People" }).click();
  await page.getByRole("textbox", { name: "Search people" }).fill("sam");
  await expect(
    page.getByRole("button", { name: "Manage Maya Chen" })
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Manage Sam Brooks" }).click();
  await expect(page.getByText("sam@demo.example").first()).toBeVisible();
  await page.getByRole("button", { name: "Back to list" }).click();
  await page.getByRole("button", { name: "Manage Maya Chen" }).click();
  await expect(page.getByRole("heading", { name: "Person" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save changes" })
  ).toBeVisible();
  // Saving teams refreshes the directory while the profile has unsaved edits.
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Maya with unsaved edits");
  await page.route("**/api/admin/state", (route) =>
    route.fulfill({ status: 503 })
  );
  const careTeam = page.getByRole("checkbox", { name: /Customer care/u });
  const wasOnTeam = await careTeam.isChecked();
  await careTeam.click();
  await page.getByRole("button", { name: "Save teams" }).click();
  await expect(page.getByText("Teams updated")).toBeVisible();

  const warning = page
    .getByRole("alert")
    .filter({ hasText: "Couldn’t refresh the directory." });

  await expect(warning).toBeVisible();
  await expect(name).toHaveValue("Maya with unsaved edits");
  await page.unroute("**/api/admin/state");
  await warning.getByRole("button", { name: "Retry" }).click();
  await expect(warning).toBeHidden();
  await expect(name).toHaveValue("Maya with unsaved edits");
  await expect(careTeam).toBeChecked({ checked: !wasOnTeam });
  await careTeam.click();
  await page.getByRole("button", { name: "Save teams" }).click();
  await expect(careTeam).toBeChecked({ checked: wasOnTeam });
  await page.getByRole("button", { name: "Recovery link" }).click();
  await expect(page.locator("input[readonly]")).toHaveValue(/\/recover\//u);
  await page.goBack();
  await page.goBack();
  await expect(
    page.getByRole("button", { name: "Save changes" })
  ).toBeVisible();
  await expect(page.locator("input[readonly]")).toHaveCount(0);
});

test("demoting a person shows the grants left after promotion", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();

  const invitation = await page.request.post("/api/admin/invitations", {
    data: {
      name: "Role changes",
      email: `roles-${crypto.randomUUID()}@demo.example`,
    },
  });

  expect(invitation.status()).toBe(201);

  const { accessLink } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(await invitation.json());

  await page.goto(`/admin/people/${accessLink.userId}`);

  const teams = page.getByRole("checkbox", { name: /Manage teams/u });
  const admin = page.getByRole("switch", { name: /Administrator/u });
  const save = page.getByRole("button", { name: "Save permissions" });

  async function savePermissions() {
    const response = page.waitForResponse(
      (r) =>
        r.url().endsWith(`/api/admin/users/${accessLink.userId}`) &&
        r.request().method() === "PATCH"
    );

    await save.click();
    expect((await response).ok()).toBe(true);
    await expect(save).toBeDisabled();
  }

  const newLink = page.getByRole("button", { name: "New invitation link" });
  const copy = page.getByRole("button", { name: "Copy invitation link" });
  await newLink.click();
  await expect(copy).toBeVisible();
  await teams.check();
  await savePermissions();
  await expect(copy).toBeHidden();
  await expect(
    page.getByText("Permissions updated. Create a new invitation link.")
  ).toBeVisible();
  await admin.click();
  await savePermissions();
  await admin.click();
  await expect(teams).not.toBeChecked();
  await savePermissions();
  await page.reload();
  await expect(teams).toBeVisible();
  await expect(teams).not.toBeChecked();

  await newLink.click();
  await expect(copy).toBeVisible();
  const url = new URL(await page.locator("input[readonly]").inputValue());
  const preview = url.pathname.replace("/invite/", "/api/auth/invitation/");
  expect((await page.request.get(preview)).status()).toBe(200);
  await page.getByRole("button", { name: "Revoke invitation" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Revoke invitation" })
    .click();
  await expect(
    page.getByRole("button", { name: "Enable account for recovery" })
  ).toBeDisabled();
  await expect(copy).toBeHidden();
  expect((await page.request.get(preview)).status()).toBe(404);
});

test("a disabled person can be deleted after a confirmation", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();

  const invitation = await page.request.post("/api/admin/invitations", {
    data: {
      name: "Leaving soon",
      email: `leaving-${crypto.randomUUID()}@demo.example`,
    },
  });

  expect(invitation.status()).toBe(201);

  const { accessLink } = z
    .object({ accessLink: z.object({ userId: z.string() }) })
    .parse(await invitation.json());

  await page.goto(`/admin/people/${accessLink.userId}`);

  const deletePerson = page.getByRole("button", { name: "Delete person" });
  await expect(deletePerson).toBeHidden();

  await page.getByRole("button", { name: "Revoke invitation" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Revoke invitation" })
    .click();

  await deletePerson.click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toContainText("can't be restored");
  await confirmation.getByRole("button", { name: "Delete person" }).click();

  await expect(page).toHaveURL(/\/admin\/people$/u);
  await expect(page.getByText("Person deleted")).toBeVisible();
  await expect(page.getByText("Leaving soon")).toBeHidden();
});

test("direct admin links select loaded SSO and team records", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  // API calls below need the session cookie the login response sets.
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const state = z
    .object({ users: z.array(z.object({ id: z.string() })) })
    .parse(
      await page.evaluate(async () => (await fetch("/api/admin/state")).json())
    );

  const userId = required(state.users[0], "the demo has users").id;

  const responses = await page.evaluate(async (memberId) => {
    const [clientResponse, groupResponse] = await Promise.all([
      fetch("/api/admin/oidc-clients", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Direct-link application",
          clientType: "public",
          accessTeams: [{ teamId: "team_everyone" }],
          redirectUris: ["https://direct.example.test/callback"],
          postLogoutRedirectUris: [],
          allowedOrigins: [],
          allowedScopes: ["openid"],
          trusted: true,
          enabled: true,
        }),
      }),
      fetch("/api/admin/teams", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Direct-link team",
          slug: "direct-link-team",
          description: null,
          members: [{ userId: memberId, canSend: true }],
        }),
      }),
    ]);

    return {
      clientStatus: clientResponse.status,
      groupStatus: groupResponse.status,
      client: await clientResponse.json(),
      group: await groupResponse.json(),
    };
  }, userId);

  expect(responses.clientStatus).toBe(201);
  expect(responses.groupStatus).toBe(201);

  const created = {
    clientId: z.object({ clientId: z.string() }).parse(responses.client)
      .clientId,
    teamId: z.object({ teamId: z.string() }).parse(responses.group).teamId,
  };

  await page.goto(`/admin/sso-applications/${created.clientId}`);
  await expect(
    page.getByRole("heading", { name: "Direct-link application" })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Back to list" })
  ).toBeVisible();
  await page.goto(`/admin/teams/${created.teamId}`);
  await expect(
    page.getByRole("heading", { name: "Direct-link team" })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Back to list" })
  ).toBeVisible();
});

test("admin sections have their own paths", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();

  // /admin and unknown sections open the first section.
  await page.goto("/admin");
  await expect(page).toHaveURL(/\/admin\/branding$/u);
  await expect(
    page.getByRole("heading", { name: "Branding", exact: true })
  ).toBeVisible();
  await page.goto("/admin/nope");
  await expect(page).toHaveURL(/\/admin\/branding$/u);

  await page.goto("/admin/teams");
  await expect(
    page.getByRole("heading", { name: "Teams", exact: true })
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Teams" })).toHaveAttribute(
    "aria-current",
    "page"
  );
  await page.getByRole("link", { name: "Webhooks" }).click();
  await expect(page).toHaveURL(/\/admin\/webhooks$/u);
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Teams", exact: true })
  ).toBeVisible();

  await page.goto("/admin/people/invite");
  await expect(
    page.getByRole("heading", { name: "Invite person" })
  ).toBeVisible();
});

test("webhooks offer only the events this workspace sends", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();
  await page.goto("/admin/webhooks");
  await page.getByRole("button", { name: "Add endpoint" }).click();
  const events = page.getByRole("group", { name: "Events" });
  await expect(events.getByRole("checkbox")).toHaveCount(6);
  // Without the mail module there is no mail to report.
  await expect(events.getByText("Email received")).toHaveCount(0);
  await expect(events.getByRole("checkbox").first()).toBeChecked();
  await expect(events.getByText("User joined")).toBeVisible();
});

test("a people manager sees who only an administrator can manage", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const patch = (permissions: string[]) =>
    page.evaluate(async (granted) => {
      const response = await fetch("/api/admin/users/usr_demo_member", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ permissions: granted }),
      });

      return response.status;
    }, permissions);

  expect(await patch(["manage_people"])).toBe(200);

  try {
    // Signed in as Maya, who may manage people but is no administrator.
    expect(
      await page.evaluate(
        async () =>
          (
            await fetch("/api/auth/mock/login", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ userId: "usr_demo_member" }),
            })
          ).status
      )
    ).toBe(200);
    await page.goto("/admin");
    await expect(page).toHaveURL(/\/admin\/people$/u);
    await page.goto("/admin/people/usr_demo_admin");
    await expect(
      page.getByText("Only an administrator can manage this person")
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Recovery link" })
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Save changes" })
    ).toHaveCount(0);
    // A person with no more permissions than hers is hers to manage.
    await page.goto("/admin/people/usr_demo_invited");
    await expect(
      page.getByRole("button", { name: "Save changes" })
    ).toBeVisible();
  } finally {
    expect(
      await page.evaluate(
        async () =>
          (
            await fetch("/api/auth/mock/login", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ userId: "usr_demo_admin" }),
            })
          ).status
      )
    ).toBe(200);
    expect(await patch([])).toBe(200);
  }
});

const adminTeams = z.object({
  teams: z.array(
    z.object({
      id: z.string(),
      description: z.string().nullable(),
      members: z.array(z.object({ userId: z.string() })),
    })
  ),
});

test("saving a team keeps a person someone else added meanwhile", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  // API calls below need the session cookie the login response sets.
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const state = async () =>
    adminTeams.parse(
      await page.evaluate(async () => (await fetch("/api/admin/state")).json())
    ).teams;

  const created = await page.evaluate(async () => {
    const response = await fetch("/api/admin/teams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Concurrent edits",
        slug: `concurrent-${crypto.randomUUID().slice(0, 8)}`,
        description: null,
        members: [{ userId: "usr_demo_admin", canSend: true }],
      }),
    });

    return { status: response.status, body: await response.json() };
  });

  expect(created.status).toBe(201);

  const { teamId } = z.object({ teamId: z.string() }).parse(created.body);

  await page.goto(`/admin/teams/${teamId}`);
  await expect(
    page.getByRole("heading", { name: "Concurrent edits" })
  ).toBeVisible();

  // Another administrator adds someone from that person's page while this
  // one has the team open.
  const added = await page.evaluate(
    async (id) =>
      (
        await fetch("/api/admin/teams/person/usr_demo_member", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ add: [id], remove: [] }),
        })
      ).status,
    teamId
  );

  expect(added).toBe(200);

  await page.getByLabel("Description").fill("Edited meanwhile");
  await page.getByRole("button", { name: "Save team" }).click();
  await expect(page.getByText("Team updated")).toBeVisible();

  const saved = (await state()).find((team) => team.id === teamId);

  expect(saved?.description).toBe("Edited meanwhile");
  expect(saved?.members.map((member) => member.userId).toSorted()).toEqual([
    "usr_demo_admin",
    "usr_demo_member",
  ]);
});

const teamMembers = z.object({
  teams: z.array(
    z.object({
      id: z.string(),
      members: z.array(z.object({ userId: z.string(), canSend: z.boolean() })),
    })
  ),
});

test("a team's save sends only this admin's change and leaves the form clean", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const teams = async () =>
    teamMembers.parse(
      await page.evaluate(async () => (await fetch("/api/admin/state")).json())
    ).teams;

  const created = await page.evaluate(async () => {
    const response = await fetch("/api/admin/teams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Members meanwhile",
        slug: `members-${crypto.randomUUID().slice(0, 8)}`,
        description: null,
        members: [
          { userId: "usr_demo_admin", canSend: true },
          { userId: "usr_demo_member", canSend: true },
        ],
      }),
    });

    return { status: response.status, body: await response.json() };
  });

  expect(created.status).toBe(201);

  const { teamId } = z.object({ teamId: z.string() }).parse(created.body);

  // Another administrator's change from a person's page: on this team, or off it.
  const setMembership = (userId: string, member: boolean) =>
    page.evaluate(
      async ({ id, change }) =>
        (
          await fetch(`/api/admin/teams/person/${id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(change),
          })
        ).status,
      {
        id: userId,
        change: member
          ? { add: [teamId], remove: [] }
          : { add: [], remove: [teamId] },
      }
    );

  await page.goto(`/admin/teams/${teamId}`);
  const list = page.getByRole("list", { name: "Team members" });
  const rows = list.getByRole("listitem");
  await expect(rows).toHaveCount(2);

  // This admin makes Maya read-only.
  await rows
    .filter({ hasText: "Maya Chen" })
    .getByRole("switch", { name: "Can send from team inboxes" })
    .click();
  await expect(list.getByText("Read only")).toHaveCount(1);

  // Meanwhile another removes this admin from the team and adds Alex.
  expect(await setMembership("usr_demo_admin", false)).toBe(200);
  expect(await setMembership("usr_demo_invited", true)).toBe(200);

  // The form stays as this admin opened it; the save sends only Maya's change.
  const save = page.getByRole("button", { name: "Save team" });

  const patched = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      request.url().endsWith(`/api/admin/teams/${teamId}`)
  );

  await save.click();
  expect((await patched).postDataJSON()).toEqual({
    members: {
      added: [{ userId: "usr_demo_member", canSend: false }],
      removed: [],
    },
  });
  await expect(page.getByText("Team updated")).toBeVisible();

  const saved = (await teams()).find((team) => team.id === teamId);

  expect(
    saved?.members.toSorted((a, b) => a.userId.localeCompare(b.userId))
  ).toEqual([
    { userId: "usr_demo_invited", canSend: true },
    { userId: "usr_demo_member", canSend: false },
  ]);

  // Saved, the form is clean: nothing to save until the next change.
  await expect(save).toBeDisabled();
  await page.getByLabel("Description").fill("Changed");
  await expect(save).toBeEnabled();
  await page.getByLabel("Description").fill("");
  await expect(save).toBeDisabled();
});

test("Save team is independent of the open address and preserves newer edits", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.goto("/admin/teams/team_demo_support");
  const description = page.getByLabel("Description");
  await description.fill("First team description");
  await page.getByRole("button", { name: "Add address", exact: true }).click();

  const address = page
    .getByRole("group", { name: "New address" })
    .getByLabel("Address", { exact: true });

  await expect(address).toHaveValue("");
  const save = page.getByRole("button", { name: "Save team" });
  await page.route(
    "**/api/admin/teams/team_demo_support",
    async (route) => {
      await description.fill("Next team description");
      await route.continue();
    },
    { times: 1 }
  );
  await save.click();
  await expect(page.getByText("Team updated", { exact: true })).toBeVisible();
  await expect(description).toHaveValue("Next team description");
  await expect(save).toBeEnabled();
  await expect(address).toBeVisible();
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(description).toHaveValue("Next team description");
});

test("finishing a team save keeps the administrator on the page they opened", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("link", { name: "Administration" }).click();
  await page.goto("/admin/teams/team_demo_support");
  const description = page.getByLabel("Description");
  await description.fill("Updated during navigation");
  await page.route(
    "**/api/admin/teams/team_demo_support",
    async (route) => {
      if (isMobile) {
        await page
          .getByRole("button", { name: "Open administration navigation" })
          .click();
      }

      await page.getByRole("link", { name: "People", exact: true }).click();
      await expect(page).toHaveURL(/\/admin\/people$/u);
      await route.continue();
    },
    { times: 1 }
  );
  await Promise.all([
    page.waitForResponse(
      (response) => response.url().endsWith("/api/admin/state") && response.ok()
    ),
    page.getByRole("button", { name: "Save team" }).click(),
  ]);
  await expect(page.getByText("Team updated")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Invite person" })
  ).toBeVisible();
});

test("a team saved for everyone lists no members once it is not", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const created = await page.evaluate(async () => {
    const response = await fetch("/api/admin/teams", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Open to all for a while",
        slug: `open-to-all-${crypto.randomUUID().slice(0, 8)}`,
        description: null,
        members: [
          { userId: "usr_demo_admin", canSend: true },
          { userId: "usr_demo_member", canSend: true },
        ],
      }),
    });

    return { status: response.status, body: await response.json() };
  });

  expect(created.status).toBe(201);

  const { teamId } = z.object({ teamId: z.string() }).parse(created.body);

  await page.goto(`/admin/teams/${teamId}`);

  const rows = page
    .getByRole("list", { name: "Team members" })
    .getByRole("listitem");

  await expect(rows).toHaveCount(2);

  const everyone = page.getByRole("switch", {
    name: /Everyone in the workspace/u,
  });

  const save = page.getByRole("button", { name: "Save team" });

  // Saved for everyone, the team keeps no member rows.
  await everyone.click();
  await save.click();
  await expect(page.getByText("Team updated")).toBeVisible();

  // Turned back, the form shows the team as the server has it: no one on it.
  await everyone.click();
  await expect(rows).toHaveText([/No members yet/u]);
  await save.click();
  await expect(page.getByText("Team updated").first()).toBeVisible();
  await expect(save).toBeDisabled();

  const saved = teamMembers
    .parse(
      await page.evaluate(async () => (await fetch("/api/admin/state")).json())
    )
    .teams.find((team) => team.id === teamId);

  expect(saved?.members).toEqual([]);
  await expect(rows).toHaveText([/No members yet/u]);
});

const adminMailboxes = z.object({
  mailboxes: z.array(
    z.object({
      id: z.string(),
      displayName: z.string(),
      listPosting: z.string(),
    })
  ),
});

test("saving an address sends only the display name, so another admin's list posting change is kept", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const handle = `list-${crypto.randomUUID().slice(0, 8)}`;

  const created = await page.evaluate(async (slug) => {
    const post = async (path: string, json: string) => {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: json,
      });

      return { status: response.status, body: await response.json() };
    };

    const team = await post(
      "/api/admin/teams",
      JSON.stringify({
        name: "Address meanwhile",
        slug,
        description: null,
        members: [{ userId: "usr_demo_admin", canSend: true }],
      })
    );

    const mailbox = await post(
      "/api/admin/mailboxes",
      JSON.stringify({
        address: `${slug}@demo.example`,
        displayName: "Announcements",
        ownerUserId: null,
        teamId: team.body.teamId,
        delivery: "list",
        listPosting: "workspace",
      })
    );

    return { team, mailbox };
  }, handle);

  expect(created.team.status).toBe(201);
  expect(created.mailbox.status).toBe(201);

  const { teamId } = z.object({ teamId: z.string() }).parse(created.team.body);

  const { mailboxId } = z
    .object({ mailboxId: z.string() })
    .parse(created.mailbox.body);

  await page.goto(`/admin/teams/${teamId}`);
  await page.getByRole("button", { name: new RegExp(handle, "u") }).click();

  const editor = page.getByRole("group", {
    name: `Edit ${handle}@demo.example`,
  });

  await expect(editor.getByLabel("Display name")).toHaveValue("Announcements");

  // Another administrator lets only the team's members write to the list.
  const changed = await page.evaluate(
    async (id) =>
      (
        await fetch(`/api/admin/mailboxes/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ listPosting: "members" }),
        })
      ).status,
    mailboxId
  );

  expect(changed).toBe(200);

  // A forward without a destination says so.
  await editor.getByRole("radio", { name: /^Forward/u }).click();
  await expect(editor.getByText("Add an address to forward to")).toBeVisible();
  await expect(
    editor.getByRole("button", { name: "Save address" })
  ).toBeDisabled();
  await editor.getByRole("radio", { name: /^Mailing list/u }).click();
  await expect(editor.getByText("Add an address to forward to")).toHaveCount(0);

  // This one renames it, and saves only that.
  await editor.getByLabel("Display name").fill("Team news");

  const patched = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      request.url().endsWith(`/api/admin/mailboxes/${mailboxId}`)
  );

  await editor.getByRole("button", { name: "Save address" }).click();
  expect((await patched).postDataJSON()).toEqual({ displayName: "Team news" });
  await expect(page.getByText("Address updated")).toBeVisible();

  const saved = adminMailboxes
    .parse(
      await page.evaluate(async () => (await fetch("/api/admin/state")).json())
    )
    .mailboxes.find((mailbox) => mailbox.id === mailboxId);

  expect(saved).toMatchObject({
    displayName: "Team news",
    listPosting: "members",
  });
});

test("backups say when their status can't be loaded, and retry", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration assertion"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("link", { name: "Administration" })
  ).toBeVisible();

  let failing = true;
  await page.route(/\/api\/admin\/backups(?:\?|$)/u, (route) =>
    failing ? route.abort("failed") : route.continue()
  );
  await page.goto("/admin/backups");
  await expect(
    page.getByText("The backup status couldn't be loaded.")
  ).toBeVisible();
  await expect(page.getByText(/Backups are off/u)).toHaveCount(0);

  failing = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByText("The backup status couldn't be loaded.")
  ).toHaveCount(0);
  await expect(
    page.getByText(/Backups are off|The newest snapshot/u)
  ).toBeVisible();
});

test("connected apps stays usable when the directory fails", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop administration navigation"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith("/api/auth/mock/login") && r.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  let directoryRequests = 0;
  await page.route("**/api/admin/state", (route) => {
    directoryRequests++;

    return route.fulfill({ status: 503 });
  });
  await page.goto("/admin/people");
  await expect(page.getByText("Administration unavailable")).toBeVisible();
  const failedRequests = directoryRequests;

  const connected = page
    .getByRole("navigation", { name: "Administration" })
    .getByRole("link", { name: "Connected apps" });

  await connected.hover();
  await connected.click();
  await expect(
    page.getByRole("switch", { name: /Allow apps to register/u })
  ).toBeEnabled();
  expect(directoryRequests).toBe(failedRequests);
});

test("webhook editor keeps unsaved changes through a failed refresh and retry", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();
  await page.goto("/admin/webhooks/new");
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await name.fill("Operations");
  await page.route("**/api/admin/webhooks", (route) =>
    route.fulfill({ status: 503 })
  );
  await page.clock.setFixedTime(new Date(Date.now() + 20_000));
  await page.evaluate(() =>
    window.dispatchEvent(new Event("visibilitychange"))
  );

  const warning = page
    .getByRole("alert")
    .filter({ hasText: "Could not refresh webhook settings." });

  await expect(warning).toBeVisible();
  await expect(name).toHaveValue("Operations");

  await page.unroute("**/api/admin/webhooks");
  await warning.getByRole("button", { name: "Retry" }).click();
  await expect(warning).toHaveCount(0);
  await expect(name).toHaveValue("Operations");
});
