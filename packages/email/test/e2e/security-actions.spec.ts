import { expect, test } from "playwright/test";
import type { Page } from "playwright/test";

async function openDemo(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
}

async function openConversation(page: Page, subject: string) {
  await page.getByRole("button", { name: `Open ${subject}` }).click();
  await expect(
    page.getByRole("article").getByRole("heading", { name: subject })
  ).toBeVisible();
}

async function retryUnavailablePage(
  page: Page,
  path: string,
  api: string,
  falseStatus: string
) {
  await page.route(api, (route) =>
    route.fulfill({ status: 503, json: { error: { message: "Unavailable" } } })
  );
  await page.goto(path);
  const retry = page.getByRole("alert").getByRole("button", { name: "Retry" });
  await expect(retry).toBeVisible();
  await expect(page.getByText(falseStatus)).toHaveCount(0);
  await page.unroute(api);
  await retry.click();
}

test("unsubscribes from a newsletter with RFC 8058 one-click", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Unsubscribe is covered once");
  await openDemo(page);
  await openConversation(page, "Issue 341 — tools for thought");
  const message = page.locator('[data-message-id="msg_demo_05"]');
  await message
    .getByRole("button", { name: "Unsubscribe", exact: true })
    .click();
  const dialog = page.getByRole("alertdialog");
  await expect(
    dialog.getByText("Unsubscribe from Margin Notes?")
  ).toBeVisible();
  await expect(dialog).toContainText("weekly.margin-notes.example");
  await dialog.getByRole("button", { name: "Unsubscribe" }).click();
  await expect(
    page.getByText("Unsubscribed from Margin Notes", { exact: true })
  ).toBeVisible();
  await expect(message.getByTestId("unsubscribed-label")).toHaveText(
    /^Unsubscribed on /u
  );
  await expect(
    message.getByRole("button", { name: "Unsubscribe", exact: true })
  ).toHaveCount(0);
});

test("reports spam from a suspicious message", async ({ page }, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Spam reports are covered once"
  );
  await openDemo(page);
  await openConversation(page, "Updated bank details for invoice INV-2207");
  const message = page.locator('[data-message-id="msg_demo_19"]');
  await expect(message.getByTestId("sender-security-banner")).toContainText(
    "Replies go to northwind.accounts@quickmail.example"
  );

  await message.getByRole("button", { name: "Reply to this message" }).click();
  await expect(page.getByTestId("reply-to-warning")).toContainText(
    "northwind.accounts@quickmail.example"
  );
  await page.getByRole("button", { name: "Discard reply" }).click();

  await message.getByRole("button", { name: "More actions" }).click();
  await expect(page.getByRole("menuitem", { name: /phishing/iu })).toHaveCount(
    0
  );
  await page.getByRole("menuitem", { name: "Report spam" }).click();
  await expect(
    page.getByText("Reported as spam", { exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Open Updated bank details for invoice INV-2207",
    })
  ).toHaveCount(0);
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await openConversation(page, "Updated bank details for invoice INV-2207");
  await expect(message).toBeVisible();
});

test("the block dialog starts unset for each sender", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The block dialog is covered once"
  );
  await openDemo(page);

  const blockDialog = async (subject: string, messageId: string) => {
    await openConversation(page, subject);
    await page
      .locator(`[data-message-id="${messageId}"]`)
      .getByRole("button", { name: "More actions" })
      .click();
    await page.getByRole("menuitem", { name: /^Block “/u }).click();

    return page.getByRole("alertdialog");
  };

  const first = await blockDialog("Your October receipt", "msg_demo_18");
  await first.getByRole("radio", { name: /Everyone at this domain/u }).click();
  await first.getByRole("checkbox").click();
  await first.getByRole("button", { name: "Cancel" }).click();
  await expect(first).toHaveCount(0);

  const next = await blockDialog(
    "Issue 341 — tools for thought",
    "msg_demo_05"
  );

  await expect(
    next.getByRole("radio", { name: /Only this address/u })
  ).toBeChecked();
  await expect(next.getByRole("checkbox")).toBeChecked();
});

test("blocks and unblocks a domain for the whole workspace", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Workspace blocks are covered once"
  );
  await openDemo(page);
  await page.goto("/admin/blocked-senders");
  await page
    .getByRole("textbox", { name: "Address or domain to block for everyone" })
    .fill("blocked-in-e2e.example");
  await page.getByRole("button", { name: "Block", exact: true }).click();
  await expect(
    page.getByText("@blocked-in-e2e.example is blocked for everyone")
  ).toBeVisible();

  const blocks = page.getByRole("list", {
    name: "Senders blocked for everyone",
  });

  await expect(
    blocks.getByRole("listitem").filter({ hasText: "@blocked-in-e2e.example" })
  ).toContainText("Whole domain");
  await retryUnavailablePage(
    page,
    "/admin/blocked-senders",
    "**/api/admin/blocked-senders",
    "No senders are blocked for everyone."
  );
  await blocks
    .getByRole("button", { name: "Unblock @blocked-in-e2e.example" })
    .click();
  await expect(
    page.getByText("@blocked-in-e2e.example unblocked")
  ).toBeVisible();
  await expect(blocks.getByText("@blocked-in-e2e.example")).toHaveCount(0);
});

test("recovers the mail archive status after a load error", async ({
  page,
}) => {
  await openDemo(page);
  await retryUnavailablePage(
    page,
    "/admin/mail-archive",
    "**/api/mail/archive",
    "The mail archive is off."
  );
  await expect(page.getByText("10 years", { exact: true })).toBeVisible();
});

test("offers filter rules in the message menu and the folder manager", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Menus are covered once");
  await openDemo(page);
  await openConversation(page, "Your October receipt");
  const message = page.locator('[data-message-id="msg_demo_18"]');
  await message.getByRole("button", { name: "More actions" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Report spam" })
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Filter messages like this" })
  ).toBeVisible();
  await page.keyboard.press("Escape");

  await page
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .first()
    .click();
  const dialog = page.getByRole("dialog", { name: "Folders & AI sorting" });
  await expect(dialog.getByRole("tab")).toHaveText([
    "Folders",
    "Blocked",
    "Rules",
    "AI sorting",
  ]);
});

test("creates a filter with several conditions from a message on a phone", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Checks scrolling inside the mobile dialog");
  await openDemo(page);
  await openConversation(page, "Your October receipt");
  await page
    .locator('[data-message-id="msg_demo_18"]')
    .getByRole("button", { name: "More actions" })
    .click();
  await page
    .getByRole("menuitem", { name: "Filter messages like this" })
    .click();

  const dialog = page.getByRole("dialog", {
    name: "Filter messages like this",
  });

  async function addSubjectCondition(value: string) {
    const values = dialog.getByRole("textbox", { name: "Value" });
    const nextIndex = await values.count();

    await dialog
      .getByRole("button", { name: "Condition", exact: true })
      .click();
    await values.nth(nextIndex).fill(value);
  }

  await addSubjectCondition("receipt");
  await addSubjectCondition("October");
  await addSubjectCondition("invoice");
  await dialog.getByRole("button", { name: "Create rule" }).click();
  await expect(page.getByText("Rule created", { exact: true })).toBeVisible();
});

test("edits and toggles of a shared rule preserve each other", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Shared rule editing is covered on desktop");
  await openDemo(page);
  const rules = "/api/mail/mailboxes/mbx_demo_support/rules";

  const data = {
    name: "File receipts",
    conditions: [{ type: "hasAttachment" }],
    actions: [{ type: "archive" }],
  };

  const response = await page.request.post(rules, { data });
  expect(response.status()).toBe(201);
  const { rule } = await response.json();
  await page.goto("/mail/mbx_demo_support");
  // The personal mailbox the demo opened on can stay open in the tree too,
  // with a settings button of its own.
  await page
    .getByRole("navigation", { name: "Mailboxes and folders" })
    .getByRole("listitem")
    .filter({
      has: page.getByRole("button", { name: "Collapse Customer care" }),
    })
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .click();
  await page.getByRole("tab", { name: "Rules", exact: true }).click();
  const toggle = page.getByRole("switch", { name: "Turn off File receipts" });
  await expect(toggle).toBeVisible();

  const edit = await page.request.put(`${rules}/${rule.id}`, {
    data: {
      ...data,
      name: "Mark receipts read",
      actions: [{ type: "markRead" }],
    },
  });

  expect(edit.ok()).toBe(true);
  await toggle.click();
  await expect(
    page.getByRole("switch", { name: "Turn on Mark receipts read" })
  ).not.toBeChecked();
  await expect(
    page.getByRole("listitem").filter({ hasText: "Mark receipts read" })
  ).toContainText("mark as read");

  await page.getByRole("button", { name: "Edit Mark receipts read" }).click();

  const resume = await page.request.patch(`${rules}/${rule.id}`, {
    data: { enabled: true },
  });

  expect(resume.ok()).toBe(true);
  await page
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Reviewed receipts");
  await page.getByRole("button", { name: "Save rule", exact: true }).click();
  await expect(
    page.getByRole("switch", { name: "Turn off Reviewed receipts" })
  ).toBeChecked();

  // Other tests share the mailbox's rules.
  const remove = await page.request.delete(`${rules}/${rule.id}`);
  expect(remove.ok()).toBe(true);
});

test("a shared mailbox member can report mail and view blocks", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "The mailbox and message menus are covered on desktop");
  await openDemo(page);

  const login = await page.request.post("/api/auth/mock/login", {
    data: { userId: "usr_demo_member" },
  });

  expect(login.ok()).toBe(true);
  await page.goto("/mail/mbx_demo_support");
  await openConversation(page, "Can we use our own sending domain?");

  async function checkMenu(name: string) {
    await page.getByRole("button", { name, exact: true }).click();
    await expect(
      page.getByRole("menuitem", { name: "Report spam" })
    ).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /^Block “/u })).toHaveCount(
      0
    );
    const menu = page.getByRole("menu", { name, exact: true });
    await menu.press("Escape");
    await expect(menu).toBeHidden();
  }

  await checkMenu("More conversation actions");
  await checkMenu("More actions");
  await page
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .first()
    .click();
  await page.getByRole("tab", { name: "Blocked", exact: true }).click();
  const panel = page.getByRole("tabpanel", { name: "Blocked" });
  await expect(panel).toBeVisible();
  await expect(
    panel.getByRole("button", { name: "Block", exact: true })
  ).toHaveCount(0);
  await expect(panel.getByRole("button", { name: /^Unblock /u })).toHaveCount(
    0
  );
});

test("a read-only team member sees reading actions without send actions", async ({
  page,
  request,
}) => {
  await openDemo(page);

  const admin = await request.post("/api/auth/mock/login", {
    data: { userId: "usr_demo_admin" },
  });

  expect(admin.ok()).toBe(true);

  const setSend = (canSend: boolean) =>
    request.patch("/api/admin/teams/team_demo_support", {
      data: {
        members: {
          added: [
            {
              userId: "usr_demo_member",
              permissions: canSend ? ["send_mail"] : [],
            },
          ],
          removed: [],
        },
      },
    });

  expect((await setSend(false)).ok()).toBe(true);

  try {
    const login = await page.request.post("/api/auth/mock/login", {
      data: { userId: "usr_demo_member" },
    });

    expect(login.ok()).toBe(true);
    await page.goto("/mail/mbx_demo_support");
    await openConversation(page, "Can we use our own sending domain?");
    const article = page.getByRole("article");
    await expect(
      article.getByRole("button", { name: /reply|forward/iu })
    ).toHaveCount(0);
    await article
      .getByRole("button", { name: "More actions", exact: true })
      .click();
    const menu = page.getByRole("menu", { name: "More actions", exact: true });
    await expect(menu.getByRole("menuitem", { name: /Print/iu })).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /reply|forward/iu })
    ).toHaveCount(0);
  } finally {
    expect((await setSend(true)).ok()).toBe(true);
  }
});
