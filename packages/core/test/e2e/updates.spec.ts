import { expect, test } from "playwright/test";

test("an admin can read release notes and dismiss just the offered version", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await Promise.all([
    page.waitForResponse("**/api/admin/updates"),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);
  await page.goto("/admin/people");

  const menu = page.getByRole("button", {
    name: "Open administration navigation",
  });

  if (isMobile) await menu.click();
  const nav = page.getByRole("navigation", { name: "Administration" });
  const update = nav.getByRole("button", { name: "Update available" });
  await nav.getByRole("link", { name: "Teams" }).click();
  await expect(
    page.getByRole("heading", { name: "Teams", exact: true })
  ).toBeVisible();

  if (isMobile) await menu.click();
  await update.click();
  const dialog = page.getByRole("dialog", { name: /Version .* is available/u });
  await expect(
    dialog.getByRole("heading", { name: "Version 0.5.0 is available" })
  ).toBeVisible();
  await expect(
    dialog.getByText("New mail folders appear after Inbox.")
  ).toBeVisible();
  await expect(
    dialog.getByText("Restored messages rejoin their original conversations.")
  ).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await update.click();
  await dialog.getByRole("button", { name: "Dismiss" }).click();
  await Promise.all([
    page.waitForResponse("**/api/admin/updates"),
    page.reload(),
  ]);

  if (isMobile) await menu.click();
  await expect(nav).toBeVisible();
  await expect(update).toHaveCount(0);

  // Only the subsequent release is simulated by the browser.
  await page.route("**/api/admin/updates", (route) =>
    route.fulfill({
      json: {
        ok: true,
        current: "0.4.2",
        latest: "0.5.1",
        releases: [
          {
            version: "0.5.1",
            date: "2026-11-22",
            notes: "### Fixed\n- Improved mail delivery.",
          },
        ],
      },
    })
  );
  await page.reload();

  if (isMobile) await menu.click();
  await update.click();
  await expect(
    dialog.getByRole("heading", { name: "Version 0.5.1 is available" })
  ).toBeVisible();
});
