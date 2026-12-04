import { expect, test } from "playwright/test";
import { z } from "zod";

test("a mail webhook names its mailboxes and says when one stops", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Webhook administration is covered once"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const member = "usr_demo_member";

  const team = await page.request.post("/api/admin/teams", {
    data: {
      name: "Webhook test team",
      slug: "webhook-test-team",
      description: null,
      members: [{ userId: member, permissions: ["send_mail"] }],
    },
  });

  const { teamId } = z.object({ teamId: z.string() }).parse(await team.json());

  const address = await page.request.post("/api/admin/mailboxes", {
    data: {
      address: "hooks@demo.example",
      displayName: "Hooks",
      ownerUserId: null,
      teamId,
    },
  });

  const { mailboxId } = z
    .object({ mailboxId: z.string() })
    .parse(await address.json());

  const permissions = (granted: string[]) =>
    page.request.patch(`/api/admin/users/${member}`, {
      data: { permissions: granted },
    });

  const login = (userId: string) =>
    page.request.post("/api/auth/mock/login", { data: { userId } });

  expect((await permissions(["manage_webhooks"])).ok()).toBe(true);
  expect((await login(member)).ok()).toBe(true);
  await page.goto("/admin/webhooks");
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Help desk");
  const url = page.getByLabel("Endpoint URL", { exact: true });
  await url.fill("http://desk.example.com/hooks");
  await expect(page.getByText("Webhook URL must use HTTPS")).toBeVisible();
  await url.fill("https://desk.example.com/hooks");
  await expect(page.getByText("Webhook URL must use HTTPS")).toHaveCount(0);
  const events = page.getByRole("group", { name: "Events" });
  await events.getByRole("checkbox").first().uncheck();
  await events.getByText("Email received").click();
  const mailboxes = page.getByRole("group", { name: "Mailboxes" });
  await expect(mailboxes).toContainText("only while you can open them");
  const create = page.getByRole("button", { name: "Create webhook" });
  await expect(create).toBeDisabled();

  const noMailbox = page.getByText("Choose what its events are about.");

  await expect(noMailbox).toBeVisible();
  await mailboxes.getByText("hooks@demo.example").click();
  await expect(create).toBeEnabled();
  await expect(noMailbox).toHaveCount(0);
  await create.click();
  await expect(
    page.getByRole("heading", { name: "Copy the signing secret" })
  ).toBeVisible();
  await page.keyboard.press("Escape");

  // Maya saved the webhook, then left the team. Its configuration is still valid for the administrator.
  await expect(page).toHaveURL(/\/admin\/webhooks\/whk_/u);
  expect((await login("usr_demo_admin")).ok()).toBe(true);
  expect(
    (
      await page.request.patch(`/api/admin/teams/${teamId}`, {
        data: { members: { removed: [member] } },
      })
    ).ok()
  ).toBe(true);
  expect((await permissions([])).ok()).toBe(true);
  await page.reload();

  const resume = page.getByRole("button", {
    name: "Resume delivery with my access",
  });

  const resaved = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      request.url().includes("/api/admin/webhooks/")
  );

  await resume.click();
  expect((await resaved).postDataJSON()).toEqual({
    resourceIds: [mailboxId],
  });
  await expect(resume).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Save changes" })
  ).toBeDisabled();

  // The mailbox goes away: its mail can no longer be delivered, and both views say so.
  expect(
    await page.evaluate(
      async (id) =>
        (await fetch(`/api/admin/mailboxes/${id}`, { method: "DELETE" }))
          .status,
      mailboxId
    )
  ).toBe(200);
  await page.goto("/admin/webhooks");
  const row = page.getByRole("button", { name: /Help desk/u });
  await expect(row.getByText("Partly unavailable")).toBeVisible();
  await expect(row).toContainText("Events about 1 of 1 are not delivered");
  await row.click();
  await expect(resume).toHaveCount(0);
  await expect(
    page.getByText(
      "Something it covered is gone or no longer gets events; remove it here."
    )
  ).toBeVisible();
});

test("renaming a webhook preserves a pause made by another administrator", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();

  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  const data = {
    name: "Rename this endpoint",
    url: "https://hooks.example.org/notify",
    events: ["email.received"],
    resourceIds: ["mbx_demo_personal"],
    enabled: true,
  };

  const created = await page.request.post("/api/admin/webhooks", { data });
  expect(created.status()).toBe(201);

  const {
    webhook: { id },
  } = z
    .object({ webhook: z.object({ id: z.string() }) })
    .parse(await created.json());

  const path = `/api/admin/webhooks/${id}`;
  await page.goto(`/admin/webhooks/${id}`);
  const name = page.getByLabel("Name", { exact: true });
  await expect(name).toHaveValue(data.name);
  expect(
    (await page.request.put(path, { data: { ...data, enabled: false } })).ok()
  ).toBe(true);
  await name.fill("Renamed endpoint");

  const written = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === path && r.request().method() === "PATCH"
  );

  await page.getByRole("button", { name: "Save changes" }).click();
  const response = await written;
  expect(response.request().postDataJSON()).toEqual({
    name: "Renamed endpoint",
  });
  expect(await response.json()).toMatchObject({
    webhook: { name: "Renamed endpoint", enabled: false },
  });
  await expect(page.getByRole("switch")).not.toBeChecked();

  const url = page.getByLabel("Endpoint URL");
  const sendTest = page.getByRole("button", { name: "Send test" });
  await url.fill("https://new.example.org/hook");
  await expect(sendTest).toBeDisabled();
  await url.fill(data.url);
  await expect(sendTest).toBeEnabled();
  await url.fill("https://new.example.org/hook");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(sendTest).toBeEnabled();
});
