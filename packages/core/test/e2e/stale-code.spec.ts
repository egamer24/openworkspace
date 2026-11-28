import { expect, test } from "playwright/test";

// A deploy removes the hashed chunks an open tab's code refers to: the tab
// reloads once for the new version's, and if the code is still missing it
// offers a reload instead of leaving the page blank.
test("a screen whose code is gone reloads once, then offers to reload", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(
    page.getByRole("heading", { name: "Hello, Sam Brooks" })
  ).toBeVisible();

  // The profile settings screen's chunk, as a deploy removed it.
  const profileChunk = /\/assets\/profile-page-[^/]+\.js$/u;

  await page.route(profileChunk, (route) =>
    route.fulfill({ status: 404, body: "Not found" })
  );
  let reloads = 0;

  page.on("load", () => {
    reloads += 1;
  });
  await page.getByRole("link", { name: "Settings" }).click();

  await expect(
    page.getByRole("heading", { name: "A new version is available" })
  ).toBeVisible();
  expect(reloads).toBe(1);

  // The reload gets the code the server has now.
  await page.unroute(profileChunk);
  await page.getByRole("button", { name: "Reload" }).click();
  await expect(
    page.getByRole("heading", { name: "Profile", exact: true })
  ).toBeVisible();
});
