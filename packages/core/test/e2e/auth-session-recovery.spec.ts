import { expect, test } from "playwright/test";

import { required } from "../../shared/invariant.ts";

for (const failure of ["server", "network"] as const) {
  test(`keeps a session recoverable after an initial ${failure} error`, async ({
    page,
    context,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Open seeded local demo" }).click();
    await expect(
      page.getByRole("heading", { name: "Hello, Sam Brooks" })
    ).toBeVisible();

    const cookie = required(
      (await context.cookies()).find((item) => item.name === "op_session_dev"),
      "the demo sign-in sets the session cookie"
    );

    let failing = true;
    let attempts = 0;
    await page.route(/\/api\/bootstrap(?:\?|$)/u, async (route) => {
      if (!failing) return route.continue();
      attempts += 1;

      if (failure === "network") return route.abort("failed");
      await route.fulfill({
        status: 503,
        json: { ok: false, error: { message: "Temporarily unavailable" } },
      });
    });
    await page.goto("/settings/sessions");
    await expect(
      page.getByRole("heading", { name: "Could not check session" })
    ).toBeVisible();
    expect(attempts).toBeGreaterThanOrEqual(2);
    await expect(
      page.getByRole("button", { name: "Continue with passkey" })
    ).toHaveCount(0);
    await expect(page).toHaveURL(/\/settings\/sessions$/u);
    expect(
      (await context.cookies()).find((item) => item.name === "op_session_dev")
        ?.value
    ).toBe(cookie.value);

    failing = false;
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Sessions", exact: true })
    ).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/sessions$/u);
    expect(
      (await context.cookies()).find((item) => item.name === "op_session_dev")
        ?.value
    ).toBe(cookie.value);

    // A confirmed missing session must still lead to sign-in, unlike a failed check.
    await context.clearCookies({ name: "op_session_dev" });
    await page.goto("/");
    await expect(
      page.getByRole("button", { name: "Continue with passkey" })
    ).toBeVisible();
  });
}

test("retries the session check after a confirmed sign-in or sign-out", async ({
  page,
}) => {
  await page.goto("/");
  const login = page.getByRole("button", { name: "Open seeded local demo" });
  const home = page.getByRole("heading", { name: "Hello, Sam Brooks" });
  const error = page.getByRole("heading", { name: "Could not check session" });
  const retry = page.getByRole("button", { name: "Retry", exact: true });
  await expect(login).toBeVisible();

  let failing = true;
  await page.route(/\/api\/bootstrap(?:\?|$)/u, (route) =>
    failing ? route.fulfill({ status: 503 }) : route.continue()
  );
  let mutations = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/api\/auth\/(mock\/login|logout)$/u.test(request.url())
    ) {
      mutations++;
    }
  });

  await login.click();
  await expect(error).toBeVisible();
  await expect(login).toHaveCount(0);
  failing = false;
  await retry.click();
  await expect(home).toBeVisible();

  failing = true;
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(error).toBeVisible();
  await expect(home).toHaveCount(0);
  failing = false;
  await retry.click();
  await expect(login).toBeVisible();
  expect(mutations).toBe(2);
});
