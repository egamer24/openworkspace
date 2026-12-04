import { expect, test } from "playwright/test";
import type { Locator, Page } from "playwright/test";
import { z } from "zod";

test("moves a paragraph with an inline image and keeps it in the reopened draft", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByPlaceholder("Subject").fill("Screenshot notes");
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.fill("See screenshot");
  await composer.locator('input[type="file"][accept]').setInputFiles({
    name: "screen.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6WQAAAAASUVORK5CYII=",
      "base64"
    ),
  });
  const image = body.getByRole("img", { name: "screen.png" });
  await expect(image).toBeVisible();
  await body.press("ControlOrMeta+a");

  const clipboard = await body.evaluateHandle((element) => {
    const data = new DataTransfer();
    element.dispatchEvent(
      new ClipboardEvent("cut", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      })
    );

    return data;
  });

  await expect(image).toHaveCount(0);

  await body.fill("Overview");
  await body.press("End");
  await body.press("Enter");
  await body.evaluate((element, data) => {
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      })
    );
  }, clipboard);
  await expect(image).toBeVisible();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  await page.goto("/mail/mbx_demo_personal/drafts");
  await page
    .getByRole("button", { name: /^Open Screenshot notes from/u })
    .click();
  await expect(body).toContainText("See screenshot");
  await expect(image).toBeVisible();
  await expect(composer.getByText("Inline", { exact: true })).toBeVisible();
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard draft" })
    .click();
  await expect(composer).toHaveCount(0);
});

test("keeps pasted table cells through a body edit, draft reopen and send", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("grace@example.net");
  await to.press("Enter");
  await composer.getByPlaceholder("Subject").fill("Quarterly table");
  const editor = composer.getByRole("textbox", { name: "Message body" });
  await editor.fill("Budget");
  await editor.press("End");
  await editor.press("Enter");
  await editor.evaluate((element) => {
    const data = new DataTransfer();
    data.setData("text/plain", "Team\tApril\nSales\t1200");
    data.setData(
      "text/html",
      "<table><tr><th>Team</th><th>April</th></tr><tr><td>Sales</td><td>1200</td></tr></table>"
    );
    element.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      })
    );
  });
  await editor.getByText("Budget", { exact: true }).click();
  // The line's start on macOS (Home scrolls there), the word's elsewhere: the line is one word.
  await page.keyboard.press("ControlOrMeta+ArrowLeft");
  await page.keyboard.insertText("FYI: ");

  async function expectBudget(scope: Locator) {
    await expect(scope.getByText("FYI: Budget", { exact: true })).toBeVisible();
    const rows = scope.getByRole("table").getByRole("row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first().getByRole("columnheader")).toHaveText([
      "Team",
      "April",
    ]);
    await expect(rows.last().getByRole("cell")).toHaveText(["Sales", "1200"]);
  }

  await expectBudget(editor);
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  const mailbox = "/mail/mbx_demo_personal";
  await page.goto(`${mailbox}/drafts`);
  await page
    .getByRole("button", { name: /^Open Quarterly table from/u })
    .click();
  await expectBudget(editor);

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const response = await sent;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({
    bodyHtml: expect.stringContaining("<table"),
    bodyText: expect.stringContaining("Team\tApril\nSales\t1200"),
  });
  const { conversationId } = await response.json();
  await page.goto(`${mailbox}/sent/${conversationId}`);
  await expectBudget(page.getByRole("article"));
});

test("an oversized draft stays editable and can be sent as soon as it is shortened", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("grace@example.net");
  await to.press("Enter");
  const body = composer.getByRole("textbox", { name: "Message body" });
  const send = composer.getByRole("button", { name: "Send", exact: true });
  const oversizedWrites: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/mail/drafts/") &&
      request.postDataJSON()?.bodyText?.length > 150_000
    ) {
      oversizedWrites.push(request.url());
    }
  });

  await body.fill("report ".repeat(22_000));
  await expect(
    composer.getByText(/Shorten the message to 150,000/u)
  ).toBeVisible();
  await expect(send).toBeDisabled();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toBeVisible();
  await body.fill("Shortened report");

  const sent = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/api/mail/messages"
  );

  await send.click();
  expect((await sent).ok()).toBe(true);
  await expect(composer).toHaveCount(0);
  expect(oversizedWrites).toEqual([]);
});

test("a failed close keeps the draft editable and the next close saves it", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.fill("Keep these notes");

  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  let path = "";
  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      path = new URL(route.request().url()).pathname;
      await held;
      await route.fulfill({
        status: 503,
        json: { error: "Temporarily unavailable" },
      });
    },
    { times: 1 }
  );

  const close = composer.getByRole("button", { name: "Close composer" });
  await close.click();

  try {
    await expect.poll(() => path).toContain("/api/mail/drafts/");
    await expect(composer).toBeVisible();
  } finally {
    release();
  }

  await expect(body).toHaveText("Keep these notes");
  await body.fill("Keep these revised notes");
  await close.click();
  await expect(composer).toHaveCount(0);

  const response = await page.request.get(
    `${path}?mailboxId=mbx_demo_personal`
  );

  expect(await response.json()).toMatchObject({
    draft: { bodyText: "Keep these revised notes" },
  });
});

test("Back keeps a reply after a failed autosave until the retry succeeds", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Intro: design systems meetup/u })
    .click();
  await page
    .getByRole("button", { name: /^Reply/u })
    .last()
    .click();
  const body = page.getByRole("textbox", { name: "Reply" });

  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const saving = page.waitForRequest(
    (request) =>
      request.method() === "PUT" && request.url().includes("/api/mail/drafts/")
  );

  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      await held;
      await route.fulfill({
        status: 503,
        json: { ok: false, error: { message: "Temporarily unavailable" } },
      });
    },
    { times: 1 }
  );

  await body.fill("Keep this reply after Back");
  await saving;

  try {
    const back = page.waitForEvent("framenavigated", (frame) =>
      frame.url().endsWith("/mail/mbx_demo_personal")
    );

    await page.evaluate(() => history.back());
    await back;
    await expect(page).toHaveURL(/conv_demo_meetup$/u);
    await expect(body).toBeVisible();
  } finally {
    release();
  }

  await expect(page.getByText("Temporarily unavailable").first()).toBeVisible();
  await expect(body).toHaveText("Keep this reply after Back");

  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.evaluate(() => history.forward());
  await expect(body).toHaveText("Keep this reply after Back");

  const form = page.locator("form").filter({ has: body });
  await form.getByRole("button", { name: "Discard reply" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
});

test("Back waits for a new message's first save and Forward reopens the latest text", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const body = page.getByRole("textbox", { name: "Message body" });
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const saving = page.waitForRequest(
    (request) =>
      request.method() === "PUT" && request.url().includes("/api/mail/drafts/")
  );

  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 }
  );

  await body.fill("First version");
  await page.evaluate(() => history.back());

  try {
    await saving;
    await expect(page).toHaveURL(/compose=new-drf_/u);
    await body.press("End");
    await page.keyboard.insertText(" with a last edit");
    await expect(body).toHaveText("First version with a last edit");
  } finally {
    release();
  }

  await expect(body).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.evaluate(() => history.forward());
  await expect(body).toHaveText("First version with a last edit");
  await expect(page).toHaveURL(/compose=new-drf_/u);
});

test("Back from settings opens the draft saved while leaving Mail", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Desktop minimizes the composer to use the account menu");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const body = page.getByRole("textbox", { name: "Message body" });
  let release = () => {};

  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 }
  );

  const saving = page.waitForRequest(
    (request) =>
      request.method() === "PUT" && request.url().includes("/api/mail/drafts/")
  );

  try {
    await body.fill("Notes before leaving Mail");
    await page.getByRole("button", { name: "Minimize composer" }).click();
    await page.getByRole("button", { name: /^Account:/u }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    await saving;
  } finally {
    release();
  }

  await expect(page).toHaveURL(/\/settings/u);
  await page.goBack();
  await expect(body).toHaveText("Notes before leaving Mail");
  await expect(page).toHaveURL(/compose=new-drf_/u);
});

test("keeps a reply with an uploading attachment open across navigation", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();

  const original = page.getByRole("button", {
    name: /^Open Intro: design systems meetup/u,
  });

  await original.click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_meetup$/u);
  await page
    .getByRole("button", { name: /^Reply/u })
    .last()
    .click();
  const body = page.getByRole("textbox", { name: "Reply" });
  await body.fill("Meetup receipt");
  const form = page.locator("form").filter({ has: body });
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  let uploading = false;
  await page.route("**/cdn-cgi/local/r2/s3/**", async (route) => {
    uploading = true;
    await held;
    await route.continue();
  });
  await form.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "meetup-receipt.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("receipt"),
  });

  try {
    await expect.poll(() => uploading).toBe(true);

    // Only the desktop layout shows other conversations beside the reply.
    /* oxlint-disable landmines/no-conditional-expect */
    if (!isMobile) {
      await page
        .getByRole("button", { name: "Open Friday launch checklist" })
        .click();
      await expect(
        page
          .getByText("Wait for attachments to finish uploading before closing")
          .first()
      ).toBeVisible();
    }
    /* oxlint-enable landmines/no-conditional-expect */

    await page.evaluate(() => history.back());
    await expect(
      page
        .getByText("Wait for attachments to finish uploading before closing")
        .first()
    ).toBeVisible();
    await expect(page).toHaveURL(/\/inbox\/conv_demo_meetup$/u);
    await expect(body).toHaveText("Meetup receipt");
  } finally {
    release();
  }

  await expect(form.getByText("Attached", { exact: true })).toBeVisible();

  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await expect
    .poll(async () => {
      const result = await page.request.get(
        "/api/mail/conversations/conv_demo_meetup?mailboxId=mbx_demo_personal"
      );

      return (await result.json()).replyDraft?.attachments;
    })
    .toMatchObject([{ filename: "meetup-receipt.txt" }]);
  await original.click();
  await expect(
    form.getByText("meetup-receipt.txt", { exact: true })
  ).toBeVisible();
  await form.getByRole("button", { name: "Discard reply" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
});

test("Back and mailbox switches keep a new message open until its file is uploaded", async ({
  page,
  isMobile,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.fill("Keep the receipt");
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  let uploading = false;
  await page.route("**/cdn-cgi/local/r2/s3/**", async (route) => {
    uploading = true;
    await held;
    await route.continue();
  });
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "receipt.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("receipt"),
  });

  try {
    await expect.poll(() => uploading).toBe(true);
    await expect(page).toHaveURL(/\?compose=new-drf_/u);
    const draftUrl = page.url();
    await page.evaluate(() => history.back());
    await expect(
      page
        .getByText("Wait for attachments to finish uploading before closing")
        .first()
    ).toBeVisible();
    await expect(page).toHaveURL(draftUrl);

    // Only the desktop layout shows the mailboxes beside an open message.
    /* oxlint-disable landmines/no-conditional-expect */
    if (!isMobile) {
      const nav = page.getByRole("navigation", {
        name: "Mailboxes and folders",
      });

      await nav
        .getByRole("button", { name: /^Sent\b/u })
        .first()
        .click();
      await expect(page).toHaveURL(/\/sent\?compose=new-drf_/u);
      await expect(body).toHaveText("Keep the receipt");
      await page.evaluate(() => history.back());
      await expect(page).toHaveURL(draftUrl);

      await nav.getByRole("button", { name: /^Customer care/u }).click();
      await expect(page).toHaveURL(draftUrl);
    }
    /* oxlint-enable landmines/no-conditional-expect */

    await expect(body).toHaveText("Keep the receipt");
  } finally {
    release();
  }

  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  await page.evaluate(() => history.back());
  await expect(composer).toHaveCount(0);
  await page.evaluate(() => history.forward());
  await expect(
    composer.getByText("receipt.txt", { exact: true })
  ).toBeVisible();
});

test("reopening a compose draft shows its saved Cc, Bcc and Reply-to", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });

  async function addRecipient(field: string, address: string) {
    await composer.getByRole("button", { name: field, exact: true }).click();

    const input = composer.getByRole("combobox", {
      name: `${field} recipients`,
    });

    await input.fill(address);
    await input.press("Enter");
  }

  await addRecipient("Cc", "copy@example.org");
  await addRecipient("Bcc", "blind@example.org");
  await composer.getByRole("button", { name: "Reply-to", exact: true }).click();
  const replyTo = composer.getByRole("textbox", { name: "Reply-to" });
  await replyTo.fill("replies@example.org");
  await expect(page).toHaveURL(/compose=new-drf_/u);
  const draftUrl = page.url();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  await page.goto(draftUrl);
  await expect(
    composer.getByText("copy@example.org", { exact: true })
  ).toBeVisible();
  await expect(
    composer.getByText("blind@example.org", { exact: true })
  ).toBeVisible();
  await expect(replyTo).toHaveValue("replies@example.org");
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard draft" })
    .click();
});

test("a reply keeps recipient edits when leaving before writing any text", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Intro: design systems meetup/u })
    .click();
  const reply = page.getByRole("button", { name: /^Reply/u }).last();
  const body = page.getByRole("textbox", { name: "Reply", exact: true });

  // Opening a reply with its default recipients should leave no draft behind.
  await reply.click();
  await expect(body).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goForward();
  await expect(reply).toBeVisible();
  await expect(body).toHaveCount(0);

  await reply.click();
  const form = page.locator("form").filter({ has: body });
  await form.getByRole("button", { name: "Bcc", exact: true }).click();
  const input = form.getByRole("combobox", { name: "Bcc recipients" });
  await input.fill("reviewer@example.org");
  await input.press("Enter");
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goForward();
  await expect(
    form.getByText("reviewer@example.org", { exact: true })
  ).toBeVisible();
  await form.getByRole("button", { name: "Discard reply" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
  await expect(body).toHaveCount(0);
});

/** Opens a new message, writes `text` and holds its first save until `release`. */
async function holdFirstSave(page: Page, text: string) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const puts: string[] = [];

  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      request.url().includes("/api/mail/drafts/")
    ) {
      puts.push(new URL(request.url()).pathname);
    }
  });

  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 }
  );

  const first = page.waitForRequest(
    (request) =>
      request.method() === "PUT" && request.url().includes("/api/mail/drafts/")
  );

  await body.fill(text);
  await first;

  return {
    composer,
    body,
    puts,
    release: () => release(),
    saved: async () => {
      const response = await page.request.get(
        `${puts[0]}?mailboxId=mbx_demo_personal`
      );

      return z
        .object({ draft: z.object({ bodyText: z.string() }) })
        .parse(await response.json()).draft.bodyText;
    },
  };
}

test("typing on while a save is in flight saves the latest text after it", async ({
  page,
}) => {
  const draft = await holdFirstSave(page, "First draft");

  try {
    await draft.body.press("End");
    await page.keyboard.insertText(" with more");
    await draft.body.pressSequentially(" and the rest");
    // Long enough for the next autosave: it waits for the one in flight.
    // oxlint-disable-next-line landmines/no-fixed-sleep -- a save that never starts has no event to wait for
    await page.waitForTimeout(2500);
    expect(draft.puts).toHaveLength(1);
  } finally {
    draft.release();
  }

  await expect.poll(draft.saved).toBe("First draft with more and the rest");
  expect(new Set(draft.puts).size).toBe(1);
  await expect(page.getByText(/changed in another window/u)).toHaveCount(0);
  await draft.composer.getByRole("button", { name: "Close composer" }).click();
  await expect(draft.composer).toHaveCount(0);
  await page.request.delete(`${draft.puts[0]}?mailboxId=mbx_demo_personal`);
});

test("closing during a save waits for it and saves the last edit", async ({
  page,
}) => {
  const draft = await holdFirstSave(page, "Closing notes");

  try {
    await draft.body.press("End");
    await page.keyboard.insertText(" final");
    await draft.composer
      .getByRole("button", { name: "Close composer" })
      .click();
    await expect(draft.composer).toBeVisible();
  } finally {
    draft.release();
  }

  await expect(draft.composer).toHaveCount(0);
  expect(await draft.saved()).toBe("Closing notes final");
  await page.request.delete(`${draft.puts[0]}?mailboxId=mbx_demo_personal`);
});

test.describe("a mail app's HTML-only draft", () => {
  const bodyHtml = "<table><tr><th>April</th><td>1200</td></tr></table>";
  const mailboxId = "mbx_demo_personal";
  const id = "drf_monthly-budget";
  const endpoint = `/api/mail/drafts/${id}?mailboxId=${mailboxId}`;
  const url = `/mail/${mailboxId}?compose=${id}`;

  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Open seeded local demo" }).click();
    await expect(page).toHaveURL(/\/mail\//u);

    const created = await page.request.put(endpoint, {
      data: {
        expectedVersion: 0,
        kind: "compose",
        subject: "Budget",
        bodyHtml,
      },
    });

    expect(created.ok()).toBe(true);

    const results = await page.request.get(
      `/api/mail/conversations?folder=drafts&mailboxId=${mailboxId}&search=April`
    );

    expect(await results.json()).toMatchObject({
      conversations: expect.arrayContaining([
        expect.objectContaining({
          id,
          preview: expect.stringMatching(/April.*1200/iu),
        }),
      ]),
    });
    await page.goto(url);
    await expect(
      page.getByRole("textbox", { name: "Message body" })
    ).toContainText("April");
  });

  test.afterEach(async ({ page }) => {
    await page.request.delete(endpoint);
  });

  test("closing, changing recipients and sending preserve the table", async ({
    page,
  }) => {
    const composer = page.getByRole("dialog", { name: "New message" });
    const close = composer.getByRole("button", { name: "Close composer" });
    await close.click();
    await expect(composer).toHaveCount(0);
    expect(await (await page.request.get(endpoint)).json()).toMatchObject({
      draft: { version: 1, bodyHtml, bodyText: "", editorHtml: null },
    });

    await page.goto(url);
    const to = composer.getByRole("combobox", { name: "To recipients" });
    await to.fill("grace@example.net");
    await to.press("Enter");
    await close.click();
    await expect(composer).toHaveCount(0);
    expect(await (await page.request.get(endpoint)).json()).toMatchObject({
      draft: {
        to: ["grace@example.net"],
        bodyHtml,
        bodyText: "",
        editorHtml: null,
      },
    });

    await page.goto(url);

    const sent = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/mail/messages"
    );

    await composer.getByRole("button", { name: "Send", exact: true }).click();
    const response = await sent;
    expect(response.ok()).toBe(true);
    expect(response.request().postDataJSON()).toMatchObject({
      bodyHtml,
      bodyText: "",
    });
    await expect(composer).toHaveCount(0);
  });

  test("closing immediately after editing saves the new body", async ({
    page,
  }) => {
    const composer = page.getByRole("dialog", { name: "New message" });
    const editor = composer.getByRole("textbox", { name: "Message body" });
    await editor.press("ControlOrMeta+a");
    await editor.pressSequentially("Revised budget");
    await composer.getByRole("button", { name: "Close composer" }).click();
    await expect(composer).toHaveCount(0);
    expect(await (await page.request.get(endpoint)).json()).toMatchObject({
      draft: { bodyText: "Revised budget", bodyHtml: "<p>Revised budget</p>" },
    });
  });
});
