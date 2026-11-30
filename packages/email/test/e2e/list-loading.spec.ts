import { expect, test } from "playwright/test";

test("switching folders keeps the list on screen until the next one arrives", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const list = page.getByRole("region", { name: "Conversation list" });

  // Mail received, so not in Sent.
  const inboxRow = list.getByRole("button", {
    name: /^Open Your October receipt/u,
  });

  await expect(inboxRow).toBeVisible();

  // Sent's list is held until released.
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    (url) =>
      url.pathname === "/api/mail/conversations" &&
      url.searchParams.get("folder") === "sent",
    async (route) => {
      await held;
      await route.continue();
    }
  );

  const navigation =
    testInfo.project.name === "mobile"
      ? page.getByRole("navigation", { name: "Mailbox and folders" })
      : page.getByRole("navigation", { name: "Mailboxes and folders" });

  await navigation.getByRole("button", { name: /^Sent/u }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/sent$/u);

  // Well past the placeholder delay: Inbox's rows stay, marked busy, with
  // no skeleton and no "Loading…" in their place.
  // oxlint-disable-next-line landmines/no-fixed-sleep -- a placeholder that never appears has no event to wait for
  await page.waitForTimeout(600);
  await expect(inboxRow).toBeVisible();
  await expect(list.locator('[aria-busy="true"]').first()).toBeVisible();
  await expect(
    list.getByRole("list", { name: "Loading conversations" })
  ).toHaveCount(0);
  await expect(list.getByText("Loading…")).toHaveCount(0);

  release();
  await expect(inboxRow).toBeHidden();
  await expect(
    list.getByRole("list", { name: "Sent conversations" })
  ).toBeVisible();
  await expect(list.locator('[aria-busy="true"]')).toHaveCount(0);
});

test("switching mailboxes prefetches the unfiltered destination list once", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const listUrl = (url: URL) => url.pathname === "/api/mail/conversations";

  const filtered = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      listUrl(url) &&
      url.searchParams.get("mailboxId") === "mbx_demo_personal" &&
      url.searchParams.get("unreadOnly") === "true" &&
      (isMobile || url.searchParams.get("search") === "meetup")
    );
  });

  await page.getByRole("button", { name: "Unread", exact: true }).click();

  if (!isMobile) {
    await page
      .getByRole("searchbox", { name: /Search in Inbox/u })
      .fill("meetup");
  }

  await filtered;

  const filters: (string | null)[][] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());

    if (
      listUrl(url) &&
      url.searchParams.get("mailboxId") === "mbx_demo_support" &&
      url.searchParams.get("folder") === "inbox"
    ) {
      filters.push([
        url.searchParams.get("search"),
        url.searchParams.get("unreadOnly"),
      ]);
    }
  });
  const target = page.getByRole("button", { name: /^Customer care/u });

  if (isMobile) {
    await page.getByRole("button", { name: /^Mailbox:/u }).click();
  } else {
    await target.hover();
  }

  await expect.poll(() => filters).toEqual([[null, null]]);
  await target.click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support$/u);
  await expect(
    page
      .getByRole("region", { name: "Conversation list" })
      .getByRole("button", { name: /^Open /u })
      .first()
  ).toBeVisible();
  expect(filters).toEqual([[null, null]]);
});

for (const path of [
  "/api/mail/mailboxes",
  "/api/mail/mailboxes/mbx_demo_personal/folders",
]) {
  test(`Inbox survives a failed refresh of ${path} and closes on denied access`, async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Open seeded local demo" }).click();
    const row = page.getByRole("button", { name: "Open Your October receipt" });
    await expect(row).toBeVisible();

    let status = 503;
    await page.route(`**${path}`, (route) =>
      route.fulfill({
        status,
        json: { ok: false, error: { message: "Mailbox request failed" } },
      })
    );
    // Returning to a stale Inbox refreshes the mailbox list and folders.
    await page.clock.setFixedTime(new Date(Date.now() + 60_000));

    const focus = () =>
      page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

    let failures = 0;

    const retried = page.waitForResponse(
      (r) => r.url().endsWith(path) && r.status() === 503 && ++failures === 2
    );

    await focus();
    await (await retried).finished();

    await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/mail/conversations" && r.ok()
      ),
      page.getByRole("button", { name: "Refresh", exact: true }).click(),
    ]);
    await expect(row).toBeVisible();

    status = 403;
    await focus();
    await expect(
      page.getByText("Mailbox request failed", { exact: true })
    ).toBeVisible();
    await expect(row).toHaveCount(0);
    await page.unroute(`**${path}`);
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(row).toBeVisible();
  });
}

test("Back and Forward restore each folder's search", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("button", { name: "Open Friday launch checklist" })
  ).toBeVisible();
  const search = page.getByRole("searchbox", { name: /Search in/u });
  await search.fill("three decisions");
  await expect(
    page.getByRole("listitem").filter({ hasText: "three decisions" })
  ).toBeVisible();

  const nav = page.getByRole("navigation", {
    name: isMobile ? "Mailbox and folders" : "Mailboxes and folders",
  });

  await nav.getByRole("button", { name: /^Sent/u }).click();
  await expect(page.getByRole("heading", { name: "Sent" })).toBeVisible();
  await search.fill("invoice");
  await expect(page).toHaveURL(/\/sent\?q=invoice$/u);
  await page.goBack();
  await expect(search).toHaveValue("three decisions");
  await expect(
    page.getByRole("listitem").filter({ hasText: "three decisions" })
  ).toBeVisible();
  await page.goForward();
  await expect(search).toHaveValue("invoice");
  await page.reload();
  await expect(search).toHaveValue("invoice");
});
