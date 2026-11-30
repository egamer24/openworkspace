import { expect, test } from "playwright/test";
import type { Locator, Page } from "playwright/test";

async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
}

/** Hold the first save while the user changes the same field again. */
async function editDuringSave(
  page: Page,
  field: Locator,
  save: Locator,
  path: string
) {
  let release = () => {};

  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });

  const endpoint = (url: URL) => url.pathname === path;
  await page.route(endpoint, async (route) => {
    if (route.request().method() === "PUT") await promise;
    await route.continue();
  });

  const pending = page.waitForRequest(
    (req) => endpoint(new URL(req.url())) && req.method() === "PUT"
  );

  await field.fill("First edit");
  await save.click();
  await pending;

  try {
    await field.fill("Second edit");
  } finally {
    release();
  }

  await expect(save).toBeEnabled();
  await expect(field).toHaveValue("Second edit");

  const saved = page.waitForResponse(
    (response) =>
      endpoint(new URL(response.url())) && response.request().method() === "PUT"
  );

  await save.click();
  expect((await saved).ok()).toBe(true);
  await expect(save).toBeDisabled();
}

test("AI rules keep the edit made during Save", async ({ page }) => {
  await openDemo(page);

  const openRules = async () => {
    await page
      .getByRole("button", { name: "Manage folders and AI sorting" })
      .filter({ visible: true })
      .first()
      .click();
    await page.getByRole("tab", { name: "AI sorting" }).click();
  };

  await openRules();
  const field = page.getByLabel("Classification rules");
  await editDuringSave(
    page,
    field,
    page.getByRole("button", { name: "Save rules" }),
    "/api/mail/mailboxes/mbx_demo_personal/ai"
  );
  await page.reload();
  await openRules();
  await expect(field).toHaveValue("Second edit");
});

test("a rule can match a specific mailing list", async ({ page }, testInfo) => {
  await openDemo(page);
  await page
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .filter({ visible: true })
    .first()
    .click();
  await page.getByRole("tab", { name: "Rules" }).click();
  await page.getByRole("button", { name: "New rule" }).click();
  const name = `List receipts ${testInfo.project.name}`;
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await page.getByRole("combobox", { name: "Condition" }).click();
  await page.getByRole("option", { name: "Mailing list" }).click();
  await page.getByRole("combobox", { name: "Comparison" }).click();
  await page.getByRole("option", { name: "contains" }).click();
  await page.getByRole("button", { name: "Test on recent mail" }).click();
  await expect(page.getByText("Enter part of the list ID")).toBeVisible();
  await page.getByRole("textbox", { name: "Value" }).fill("news.example.com");
  await page.getByRole("tab", { name: "Folders", exact: true }).click();
  await expect(page.getByLabel("New folder name")).toBeVisible();
  await page.getByRole("tab", { name: "Rules", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Value" })).toHaveValue(
    "news.example.com"
  );
  await page.getByRole("button", { name: "Test on recent mail" }).click();

  const result = page.getByText(
    /Matches \d+ of the last \d+ incoming messages/u
  );

  await expect(result).toBeVisible();
  await page.getByRole("button", { name: "Action", exact: true }).click();

  const extra = page
    .getByRole("combobox", { name: "Action", exact: true })
    .nth(1);

  await extra.click();
  await expect(page.getByRole("option", { name: "Move to Trash" })).toHaveCount(
    0
  );
  await page.getByRole("option", { name: "Mark as read" }).click();
  await expect(result).toBeVisible();
  await page
    .getByRole("textbox", { name: "Value" })
    .fill("newsletters.example.com");
  await expect(result).toHaveCount(0);
  await page.getByRole("button", { name: "Create rule" }).click();
  await page.getByRole("button", { name: `Edit ${name}` }).click();
  await expect(page.getByRole("textbox", { name: "Value" })).toHaveValue(
    "newsletters.example.com"
  );
});

test("auto-reply saves only the entered interval", async ({ page }) => {
  await openDemo(page);
  await page.goto("/settings/auto-reply");

  const interval = page
    .getByRole("spinbutton", { name: /The same sender/u })
    .first();

  const save = page.getByRole("button", { name: "Save", exact: true }).first();
  const days = (await interval.inputValue()) === "12" ? "15" : "12";
  await interval.fill("60");
  await expect(interval).toHaveAccessibleDescription(
    "Enter a whole number of days from 1 to 30"
  );
  await expect(save).toBeDisabled();
  await interval.fill(days);
  await save.click();
  await expect(
    page.getByText("Auto-reply saved", { exact: true })
  ).toBeVisible();
  await page.reload();
  await expect(interval).toHaveValue(days);
});

test("auto-reply keeps the subject edited during Save", async ({ page }) => {
  await openDemo(page);
  await page.goto("/settings/auto-reply");
  const field = page.getByLabel("Subject", { exact: true }).first();
  await editDuringSave(
    page,
    field,
    page.getByRole("button", { name: "Save", exact: true }).first(),
    "/api/mail/mailboxes/mbx_demo_personal/auto-reply"
  );
  await page.reload();
  await expect(field).toHaveValue("Second edit");
});

test("editing an auto-reply keeps it off after the Inbox banner turns it off", async ({
  page,
  context,
}) => {
  await openDemo(page);
  const path = "/api/mail/mailboxes/mbx_demo_personal/auto-reply";
  const message = { enabled: true, html: "<p>Away</p>", text: "Away" };
  expect(
    (
      await page.request.put(path, {
        data: { enabled: true, inside: message, outside: message },
      })
    ).ok()
  ).toBe(true);

  await page.goto("/settings/auto-reply");
  await page.getByLabel("Subject", { exact: true }).first().fill("Back Monday");

  const inbox = await context.newPage();
  const reads: string[] = [];
  inbox.on("request", (request) => {
    if (request.method() === "GET") reads.push(new URL(request.url()).pathname);
  });
  await inbox.goto("/mail/mbx_demo_support/inbox");
  await expect(inbox.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await inbox.goto("/mail/mbx_demo_personal/inbox");
  const off = inbox.getByRole("button", { name: "Turn off", exact: true });
  await off.click();
  await expect(off).toBeHidden();
  expect(reads).not.toContain("/api/mail/auto-replies");
  expect(reads).not.toContain(
    "/api/mail/mailboxes/mbx_demo_support/auto-reply"
  );
  expect(reads).toContain(path);

  const save = page.getByRole("button", { name: "Save", exact: true }).first();
  await save.click();
  await expect(save).toBeDisabled();

  const toggle = page
    .getByRole("switch", { name: /Send automatic replies from/u })
    .first();

  await expect(toggle).not.toBeChecked();
  expect(await (await page.request.get(path)).json()).toMatchObject({
    status: "off",
    settings: { enabled: false, inside: { subject: "Back Monday" } },
  });

  await toggle.click();
  await save.click();
  await expect
    .poll(async () => (await (await page.request.get(path)).json()).status)
    .toBe("active");
});

test("signature keeps a switch changed during Save", async ({ page }) => {
  await openDemo(page);
  await page.goto("/settings/signature");
  await page
    .getByRole("textbox", { name: "Your signature" })
    .fill("Jane from finance");
  const replies = page.getByRole("switch", { name: "Replies and forwards" });
  const updated = !(await replies.isChecked());
  const save = page.getByRole("button", { name: "Save", exact: true });
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const endpoint = (url: URL) => url.pathname === "/api/mail/signature";
  await page.route(endpoint, async (route) => {
    if (route.request().method() === "PUT") await held;
    await route.continue();
  });

  const pending = page.waitForRequest(
    (r) => endpoint(new URL(r.url())) && r.method() === "PUT"
  );

  await save.click();
  await pending;

  try {
    await replies.click();
  } finally {
    release();
  }

  await expect(save).toBeEnabled();
  await expect(replies).toBeChecked({ checked: updated });
  await save.click();
  await expect(save).toBeDisabled();
  await page.reload();
  await expect(replies).toBeChecked({ checked: updated });
});

test("signature rejects oversized images before upload and recovers a failed image", async ({
  page,
}) => {
  await openDemo(page);
  await page.goto("/settings/signature");
  await page.getByRole("textbox", { name: "Your signature" }).fill("Finance");
  const save = page.getByRole("button", { name: "Save", exact: true });
  const picker = page.getByRole("button", { name: "Insert inline image" });
  const intents: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/uploads"
    ) {
      intents.push(request.postDataJSON().filename);
    }
  });

  async function chooseImage(name: string, buffer: Buffer) {
    const chooser = page.waitForEvent("filechooser");
    await picker.click();
    await (await chooser).setFiles({ name, mimeType: "image/png", buffer });
  }

  await chooseImage("too-big.png", Buffer.alloc(1_000_001));
  await expect(
    page.getByText(/Images are limited to 1 MB each.*too-big\.png/u)
  ).toBeVisible();
  expect(intents).toEqual([]);

  await page.route(
    "**/cdn-cgi/local/r2/s3/**",
    (route) => route.fulfill({ status: 503 }),
    { times: 1 }
  );
  await chooseImage(
    "logo.png",
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO6RrHkAAAAASUVORK5CYII=",
      "base64"
    )
  );
  const retry = page.getByRole("button", { name: "Retry logo.png" });
  await expect(retry).toBeVisible();
  await save.click();
  await expect(
    page.getByText("Retry or remove logo.png before saving")
  ).toBeVisible();
  await retry.click();
  await expect(
    page.getByRole("button", { name: "Remove logo.png" })
  ).toBeHidden();
  await save.click();
  await expect(
    page.getByText("Signature saved", { exact: true })
  ).toBeVisible();
  await page.reload();
  await expect(
    page
      .getByRole("textbox", { name: "Your signature" })
      .getByRole("img", { name: "logo.png", exact: true })
  ).toBeVisible();
  expect(intents).toEqual(["logo.png", "logo.png"]);
});

for (const editor of ["auto-reply", "AI sorting"] as const) {
  test(`${editor} keeps unsaved input after a failed background refresh`, async ({
    page,
  }) => {
    await openDemo(page);
    const autoReply = editor === "auto-reply";

    if (autoReply) {
      await page.goto("/settings/auto-reply");
    } else {
      await page
        .getByRole("button", { name: "Manage folders and AI sorting" })
        .filter({ visible: true })
        .first()
        .click();
      await page.getByRole("tab", { name: "AI sorting" }).click();
    }

    const field = page
      .getByLabel(autoReply ? "Subject" : "Classification rules", {
        exact: true,
      })
      .first();

    await field.fill("Keep this edit");

    const path = `/api/mail/mailboxes/mbx_demo_personal/${autoReply ? "auto-reply" : "ai"}`;
    await page.route(`**${path}`, (route) => route.fulfill({ status: 503 }));
    // Returning to a stale tab refetches the query, with one automatic retry.
    await page.clock.setFixedTime(new Date(Date.now() + 20_000));

    const refresh = () =>
      page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));

    let failures = 0;

    const failedTwice = page.waitForResponse((response) => {
      if (!response.url().endsWith(path) || response.status() !== 503) {
        return false;
      }

      return ++failures === 2;
    });

    await refresh();
    await (await failedTwice).finished();
    await page.unroute(`**${path}`);
    await expect(field).toHaveValue("Keep this edit");

    const recovered = page.waitForResponse(
      (response) => response.url().endsWith(path) && response.ok()
    );

    await refresh();
    await recovered;
    await expect(field).toHaveValue("Keep this edit");
  });
}

test("auto-reply reports a failed mailbox list load", async ({ page }) => {
  await openDemo(page);
  await page.route("**/api/mail/auto-replies", (route) =>
    route.fulfill({ status: 503 })
  );
  await page.goto("/settings/auto-reply");
  await expect(
    page.getByRole("alert").filter({ hasText: "Mailboxes couldn’t be loaded." })
  ).toBeVisible();
  await expect(page.getByText("You have no mailbox of your own.")).toHaveCount(
    0
  );
});

test("Mail → Notifications keeps a mailbox turned off, and points to this device's switch", async ({
  page,
}) => {
  await openDemo(page);
  await page.goto("/settings/mail-notifications");

  const mailbox = page.getByRole("switch").first();
  await expect(mailbox).toBeChecked();

  const saved = (enabled: boolean) =>
    page.waitForResponse(
      (response) =>
        response.url().includes("/api/notifications/preferences/") &&
        response.request().method() === "PUT" &&
        response.request().postDataJSON().enabled === enabled
    );

  const off = saved(false);
  await mailbox.click();
  expect((await off).ok()).toBe(true);
  await page.reload();
  await expect(mailbox).not.toBeChecked();

  // Back on, as the demo had it.
  const on = saved(true);
  await mailbox.click();
  expect((await on).ok()).toBe(true);

  await page.getByRole("link", { name: "Account → Notifications" }).click();
  await expect(page).toHaveURL(/\/settings\/notifications$/u);
  await expect(page.getByText("This device", { exact: true })).toBeVisible();
});
