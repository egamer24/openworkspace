import { expect, test } from "playwright/test";
import { z } from "zod";

/** The mail module's address editors, in a team's card under Administration → Teams. */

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
        members: [{ userId: "usr_demo_admin", permissions: ["send_mail"] }],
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
      await page.evaluate(async () =>
        (await fetch("/api/admin/mailboxes")).json()
      )
    )
    .mailboxes.find((mailbox) => mailbox.id === mailboxId);

  expect(saved).toMatchObject({
    displayName: "Team news",
    listPosting: "members",
  });
});
