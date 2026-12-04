import { required } from "@open-workspace/core/shared";
import { expect, test } from "playwright/test";
import type { Locator, Page, Route } from "playwright/test";
import { z } from "zod";

/** Where the browser PUTs attachments locally: the mail bucket's presigned URLs on Alchemy's local S3 endpoint. */
const LOCAL_S3_PATH = "/cdn-cgi/local/r2/s3/";

function mailNavigation(page: Page) {
  return page.getByRole("navigation", { name: "Mailboxes and folders" });
}

/** Selects these conversations in the list, one click after another. */
async function selectConversations(page: Page, subjects: string[]) {
  for (const subject of subjects) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- clicks on one page are steps, taken in order
    await page.getByRole("button", { name: `Select ${subject}` }).click();
  }
}

/** A conversation as the API returns it: the fields these tests rewrite, every other field kept. */
const conversationBodySchema = z.looseObject({
  messages: z.array(z.looseObject({ id: z.string() })),
});

/** A read-state change the app posts. */
const readChangeSchema = z.object({ isRead: z.boolean() });

function folderButton(page: Page, name: string) {
  return mailNavigation(page).getByRole("button", {
    name: new RegExp(`^${name}`, "u"),
  });
}

/** Older, already-read messages start collapsed to a one-line summary. */
async function expandMessage(message: Locator) {
  await expect(message).toBeVisible();
  const toggle = message.getByRole("button", { name: /^Show message from/u });

  if (await toggle.isVisible()) await toggle.click();
}

test("opens the seeded inbox and reads a message", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await expect(
    page.getByText("The craft behind fast software", { exact: true })
  ).toBeVisible();

  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();
  await expect(
    page
      .getByRole("article")
      .getByRole("heading", { name: "The craft behind fast software" })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Delivery status: Delivered" })
  ).toBeVisible();

  // Older read messages start collapsed to a one-line summary.
  const olderMessage = page.locator('[data-message-id="msg_demo_01"]');
  await expandMessage(olderMessage);
  await expect(
    olderMessage.getByText("Here are the notes from our design review", {
      exact: false,
    })
  ).toBeVisible();
  await olderMessage
    .getByRole("button", { name: "Reply to this message" })
    .click();
  await expect(
    page.getByText("Replying to Kai Lindqvist", { exact: false })
  ).toBeVisible();
});

test("a conversation opens with its header where it stays", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();

  const row = page.getByRole("button", {
    name: "Open Friday launch checklist",
  });

  await expect(row).toBeVisible();

  // The conversation's response waits until the loading state is measured.
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    "**/api/mail/conversations/conv_demo_maya?*",
    async (route) => {
      await held;
      await route.continue();
    }
  );

  const draftLists: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/mail/drafts") {
      draftLists.push(request.url());
    }
  });
  const loading = page.getByRole("region", { name: "Loading conversation" });
  const conversation = page.getByRole("article");

  const heading = (scope: Locator) =>
    scope.getByRole("heading", { name: "Friday launch checklist" });

  const sender = (scope: Locator) =>
    scope.getByText("Maya Chen", { exact: true });

  await row.click();
  await expect(sender(loading)).toBeVisible();
  // The list's text preview is not shown in place of the body.
  await expect(loading.getByText("I grouped the remaining work")).toHaveCount(
    0
  );

  const loadingBoxes = [
    await heading(loading).boundingBox(),
    await sender(loading).boundingBox(),
  ];

  release();
  await expect(
    conversation.getByText("I grouped the remaining work", { exact: false })
  ).toBeVisible();
  await expect(loading).toHaveCount(0);
  expect([
    await heading(conversation).boundingBox(),
    await sender(conversation).boundingBox(),
  ]).toEqual(loadingBoxes);
  expect(draftLists).toEqual([]);
});

test("opens mailboxes, folders and conversations from their paths", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // A folder id with a space, and a conversation in it.
  await page.goto("/mail/mbx_demo_personal/Pitch%20Decks/conv_demo_vertex");
  await expect(
    page
      .getByRole("article")
      .getByRole("heading", { name: "interaction details" })
  ).toBeVisible();
  await expect(page).toHaveURL(
    /\/mail\/mbx_demo_personal\/Pitch%20Decks\/conv_demo_vertex$/u
  );

  // The Inbox has no folder segment; an unknown folder falls back to it.
  await page.goto("/mail/mbx_demo_personal/inbox");
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goto("/mail/mbx_demo_personal/no-such-folder/conv_demo_vertex");
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await expect(
    page.getByRole("heading", { name: "Inbox" }).first()
  ).toBeVisible();

  await page.goto("/mail/mbx_demo_support/sent");
  await expect(
    page.getByRole("heading", { name: "Sent" }).first()
  ).toBeVisible();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support\/sent$/u);
});

test("switches apps from the header, with Git still to come", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The header switcher is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  await page.getByRole("button", { name: "Switch app, now Mail" }).click();
  await expect(page.getByRole("menuitem", { name: "Mail" })).toBeVisible();
  const git = page.getByRole("menuitem", { name: "Git" });
  await expect(git).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "Mail" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
});

test("phones switch apps from the app's name in the header", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile header assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();

  const switcher = page.getByRole("button", { name: "Switch app, now Mail" });
  await expect(switcher).toHaveText("Mail");
  await switcher.click();
  await expect(page.getByRole("menuitem", { name: "Mail" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Git" })).toHaveAttribute(
    "aria-disabled",
    "true"
  );
});

test("the account menu is the profile, a theme row, settings and sign-out", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  await page.getByRole("button", { name: /^Account:/u }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "Settings" })).toBeVisible();
  await expect(
    menu.getByRole("menuitem", { name: "Administration" })
  ).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  // Apps have their own switcher now.
  await expect(menu.getByRole("menuitem", { name: "Mail" })).toHaveCount(0);

  const theme = menu.getByRole("group", { name: "Theme" });
  await expect(theme.getByRole("menuitemradio")).toHaveCount(3);
  await theme.getByRole("menuitemradio", { name: "Dark" }).click();
  // Choosing a theme keeps the menu open.
  await expect(
    theme.getByRole("menuitemradio", { name: "Dark" })
  ).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("html")).toHaveClass(/dark/u);
  await theme.getByRole("menuitemradio", { name: "Light" }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/u);
});

test("renders only meaningful sanitized HTML without loading remote images", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "HTML isolation is covered once"
  );
  let trackingRequested = false;
  let separateHtmlRequested = false;
  let messageBodyText = "Plain fallback must not flash";

  let messageHtml = [
    '<table width="600" style="width:600px"><tbody><tr><td style="padding:32px">',
    "<p>Your one-time code is <strong>482901</strong></p>",
    '<img src="https://tracking.example.test/open.gif" alt="Tracking image">',
    "<script>parent.document.body.dataset.emailScriptRan = 'yes'</script>",
    "</td></tr></tbody></table>",
  ].join("");

  await page.route("https://tracking.example.test/**", async (route) => {
    trackingRequested = true;
    await route.abort();
  });
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.endsWith("/html")) {
      separateHtmlRequested = true;
    }
  });
  // Before the demo opens: the list may load a conversation right away.
  await page.route("**/api/mail/conversations/*", async (route) => {
    const response = await route.fetch();

    const body = conversationBodySchema.parse(await response.json());

    const message = body.messages.find((item) => item.id === "msg_demo_01");

    if (message) {
      message.bodyText = messageBodyText;
      message.bodyHtml = messageHtml;
      message.quotedText = null;
      message.remoteTokens = {
        "https://tracking.example.test/open.gif": "e2e-token",
      };
    }

    await route.fulfill({ response, json: body });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.evaluate(() => {
    document.body.dataset.plainFallbackSeen = "no";

    const observer = new MutationObserver(() => {
      if (
        document.body.textContent?.includes("Plain fallback must not flash")
      ) {
        document.body.dataset.plainFallbackSeen = "yes";
        observer.disconnect();
      }
    });

    observer.observe(document.body, {
      characterData: true,
      childList: true,
      subtree: true,
    });
  });

  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();
  await expandMessage(page.locator('[data-message-id="msg_demo_01"]'));
  const frame = page.frameLocator('iframe[title^="HTML body of"]');
  await expect(frame.getByText("482901", { exact: false })).toBeVisible();
  // Remote images go through the proxy, with the conversation's token.
  await expect(
    frame.getByRole("img", { name: "Tracking image" })
  ).toHaveAttribute(
    "src",
    /^\/api\/mail\/remote\?mailboxId=[^&]+&token=e2e-token&url=https%3A%2F%2Ftracking\.example\.test%2Fopen\.gif$/u
  );
  expect(
    await page.locator("body").getAttribute("data-email-script-ran")
  ).toBeNull();
  expect(trackingRequested).toBe(false);
  expect(separateHtmlRequested).toBe(false);
  expect(
    await page.locator("body").getAttribute("data-plain-fallback-seen")
  ).toBe("no");

  const iframe = page.locator('iframe[title^="HTML body of"]');
  await expect
    .poll(() => iframe.evaluate((element) => element.clientWidth))
    .toBeGreaterThan(300);

  const initialHeight = await iframe.evaluate(
    (element) => element.clientHeight
  );

  await frame.locator("body").evaluate((body) => {
    const lateContent = document.createElement("div");
    lateContent.style.height = "240px";
    lateContent.textContent = "Late content";
    body.append(lateContent);
  });
  await expect
    .poll(() => iframe.evaluate((element) => element.clientHeight))
    .toBeGreaterThan(initialHeight + 150);

  const documentWidth = await frame.locator("html").evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));

  expect(documentWidth.scroll).toBeLessThanOrEqual(documentWidth.client);

  messageBodyText = "hello";
  messageHtml = '<div dir="ltr">hello</div>';
  await page.reload();

  const plainMessage = page.locator('[data-message-id="msg_demo_01"]');
  await expandMessage(plainMessage);
  await expect(plainMessage.getByText("hello", { exact: true })).toBeVisible();
  await expect(plainMessage.locator("iframe")).toHaveCount(0);
});

test("opens outbound delivery details without crashing", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Delivery menu behavior is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();

  const outgoing = page.locator('[data-message-id="msg_demo_07"]');
  await outgoing
    .getByRole("button", { name: "Delivery status: Delivered" })
    .click();
  const menu = page.getByRole("menu");
  await expect(
    menu.getByText("Delivery status", { exact: true })
  ).toBeVisible();
  await expect(
    menu.getByText("kai@lumen.example", { exact: true })
  ).toBeVisible();
});

test("searches message bodies across the selected folder", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.waitForURL(/\/mail\//u);

  // An older, already read message would normally open collapsed.
  const marked = await page.request.patch(
    "/api/mail/messages/msg_demo_01/read?mailboxId=mbx_demo_personal",
    { data: { isRead: true } }
  );

  expect(marked.ok()).toBe(true);
  await page.reload();
  // The shell remounts for the resolved mailbox; type only once its list is up.
  await expect(
    page.getByRole("button", { name: /^Open Friday launch checklist/u })
  ).toBeVisible();
  const search = page.locator('input[placeholder="Search in Inbox"]:visible');
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().includes("/api/mail/conversations") &&
        response.url().includes("search=three") &&
        response.ok()
    ),
    search.fill("three decisions"),
  ]);

  await expect(
    page.getByText("The craft behind fast software", { exact: true })
  ).toBeVisible();
  await expect(
    page.getByText("Friday launch checklist", { exact: true })
  ).toHaveCount(0);
  await expect(
    page.getByRole("listitem").filter({ hasText: "three decisions" })
  ).toBeVisible();
  await page
    .getByRole("button", { name: /^Open The craft behind fast software/u })
    .click();
  await expect(
    page.getByRole("article").getByText(/the three decisions we should make/u)
  ).toBeVisible();
});

test("opens a responsive composer", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await expect(
    composer.getByRole("textbox", { name: "Message body" })
  ).toBeVisible();
  await page.getByRole("button", { name: "Cc", exact: true }).click();
  await page.getByRole("button", { name: "Bcc", exact: true }).click();
  await expect(
    composer.locator("span").filter({ hasText: /^Cc$/u })
  ).toBeVisible();
  await expect(
    composer.locator("span").filter({ hasText: /^Bcc$/u })
  ).toBeVisible();
});

test("phones switch mailboxes from the start of the dock", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  // The list is titled with the folder, under a quiet line naming its mailbox.
  const list = page.getByRole("region", { name: "Conversation list" });
  const title = list.getByRole("heading", { level: 1 });
  await expect(title).toHaveText("Inbox");
  const caption = title.locator("xpath=preceding-sibling::p");
  await expect(caption).toHaveText("sam@demo.example");
  await expect(
    list.getByRole("button", { name: /^(Switch mailbox|Mailbox:)/u })
  ).toHaveCount(0);
  await expect(page.getByText("From · Subject")).toBeHidden();

  // The dock reads mailbox, then folders; the mailbox stays put while folders scroll.
  const dock = page.getByRole("navigation", { name: "Mailbox and folders" });

  const switcher = dock.getByRole("button", {
    name: /^Mailbox: Sam Brooks/u,
  });

  await expect(dock.getByRole("button").first()).toHaveAccessibleName(
    /^Mailbox: Sam Brooks/u
  );
  await expect(switcher).toHaveAccessibleName(
    "Mailbox: Sam Brooks, unread mail in other mailboxes"
  );
  await dock.locator("[data-dock-scroller]").evaluate((scroller) => {
    scroller.scrollLeft = scroller.scrollWidth;
  });
  await expect(switcher).toBeInViewport({ ratio: 1 });

  // Back closes the sheet without leaving the folder.
  await switcher.click();
  const sheet = page.getByRole("dialog", { name: "Mailboxes" });
  await expect(sheet).toBeVisible();
  await expect(
    sheet.getByRole("button", { name: /^Sam Brooks/u })
  ).toHaveAttribute("aria-current", "true");
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\?sheet=mailboxes$/u);
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // A folder the other mailbox lacks lands on its Inbox.
  await dock.getByRole("button", { name: /^Pitch Decks/u }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/Pitch%20Decks$/u);
  await switcher.click();
  await sheet.getByRole("button", { name: /^Customer care/u }).click();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support$/u);
  await expect(title).toHaveText("Inbox");
  // A shared mailbox is captioned with its name.
  await expect(caption).toHaveText("Customer care");
  // The switcher the sheet opened from goes while the mailbox loads: the
  // list takes focus.
  await expect(list).toBeFocused();
  await expect(
    dock.getByRole("button", { name: /^Mailbox: Customer care/u })
  ).toBeVisible();

  // A folder both have stays open.
  await dock.getByRole("button", { name: "Sent", exact: true }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support\/sent$/u);
  await dock.getByRole("button", { name: /^Mailbox:/u }).click();
  await sheet.getByRole("button", { name: /^Sam Brooks/u }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/sent$/u);
  await expect(title).toHaveText("Sent");

  // The pick replaced the sheet's entry, so Back returns to the mailbox before.
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support\/sent$/u);
  await expect(sheet).toBeHidden();

  // The close button and Escape close it too.
  await dock.getByRole("button", { name: /^Mailbox:/u }).click();
  await sheet.getByRole("button", { name: "Close mailboxes" }).click();
  await expect(sheet).toBeHidden();
  await dock.getByRole("button", { name: /^Mailbox:/u }).click();
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(
    /\/mail\/mbx_demo_support\/sent\?sheet=mailboxes$/u
  );
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support\/sent$/u);

  // Closing is a step of its own: Back opens the sheet again.
  await page.goBack();
  await expect(page).toHaveURL(
    /\/mail\/mbx_demo_support\/sent\?sheet=mailboxes$/u
  );
  await expect(sheet).toBeVisible();
});

test("phones reach every folder from the dock", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  const dock = page.getByRole("navigation", { name: "Mailbox and folders" });
  // The mailbox, then system folders in the sidebar's order, then custom folders, then settings.
  await expect(dock.getByRole("button")).toHaveText([
    "SB",
    /^Inbox/u,
    "Sent",
    /^Drafts/u,
    "Archive",
    "Spam",
    "Trash",
    /^Product/u,
    /^Pitch Decks/u,
    "",
  ]);
  await expect(dock.getByRole("button", { name: /^Inbox/u })).toHaveAttribute(
    "aria-current",
    "page"
  );

  // A folder past the edge scrolls into reach and stays in view once open.
  const pitchDecks = dock.getByRole("button", { name: /^Pitch Decks/u });
  await expect(pitchDecks).not.toBeInViewport();
  await pitchDecks.click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/Pitch%20Decks$/u);
  await expect(pitchDecks).toHaveAttribute("aria-current", "page");
  await expect(pitchDecks).toBeInViewport();
  await expect(
    page
      .getByRole("region", { name: "Conversation list" })
      .getByRole("heading", { level: 1 })
  ).toHaveText("Pitch Decks");

  // The gear opens folder settings on top of everything.
  await dock
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .click();
  const settings = page.getByRole("dialog", { name: "Folders & AI sorting" });
  await expect(settings).toBeVisible();
  await expect
    .poll(() =>
      settings.evaluate((dialog) => {
        const box = dialog.getBoundingClientRect();

        return dialog.contains(
          document.elementFromPoint(box.left + box.width / 2, box.bottom - 8)
        );
      })
    )
    .toBe(true);
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/Pitch%20Decks$/u);
});

test("a custom folder moves among the system folders", async ({
  page,
}, testInfo) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  const desktop = testInfo.project.name === "desktop";

  // The sidebar (desktop) or the dock (phones) lists every folder in one order.
  const folders = desktop
    ? mailNavigation(page).locator("li li > button")
    : page
        .getByRole("navigation", { name: "Mailbox and folders" })
        .locator(
          "[data-dock-scroller] button[aria-label]:not([aria-haspopup])"
        );

  const ordered = (names: string[]) =>
    names.map((name) => new RegExp(`^${name}`, "u"));

  await expect(folders).toHaveText(
    ordered([
      "Inbox",
      "Sent",
      "Drafts",
      "Archive",
      "Spam",
      "Trash",
      "Product",
      "Pitch Decks",
    ])
  );

  await page
    .getByRole("button", { name: "Manage folders and AI sorting" })
    .filter({ visible: true })
    .first()
    .click();
  const settings = page.getByRole("dialog", { name: "Folders & AI sorting" });
  await expect(settings).toBeVisible();
  // Inbox stays first and out of the list; system folders move but can't be renamed or deleted.
  await expect(
    settings.getByRole("button", { name: "Move Inbox up" })
  ).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Rename Trash" })
  ).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Delete Trash" })
  ).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Move Sent up" })
  ).toBeDisabled();

  // Product goes above Trash, from the keyboard; focus stays on the arrow.
  const up = settings.getByRole("button", { name: "Move Product up" });
  await up.focus();
  await page.keyboard.press("Enter");
  await expect(up).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();

  await expect(folders).toHaveText(
    ordered([
      "Inbox",
      "Sent",
      "Drafts",
      "Archive",
      "Spam",
      "Product",
      "Trash",
      "Pitch Decks",
    ])
  );
  // The order is the mailbox's, so it holds after a reload.
  await page.reload();
  await expect(folders).toHaveText(
    ordered([
      "Inbox",
      "Sent",
      "Drafts",
      "Archive",
      "Spam",
      "Product",
      "Trash",
      "Pitch Decks",
    ])
  );
});

test("a minimized composer keeps what was typed", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name === "mobile", "Desktop composer assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.click();
  await page.keyboard.type("Typed before minimizing.");

  await composer.getByRole("button", { name: "Minimize composer" }).click();
  await expect(composer).toBeHidden();
  // Focus moves to the minimized window, and back as it is restored.

  const minimized = page.getByRole("region", {
    name: "Minimized message composer",
  });

  await expect(minimized.getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    composer.getByRole("button", { name: "Minimize composer" })
  ).toBeFocused();

  // The same editor, with its undo history: not one rebuilt from the draft.
  await expect(body).toContainText("Typed before minimizing.");
  await body.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(body).not.toContainText("Typed before minimizing.");
});

test("the desktop composer is a corner window the page stays usable beside", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();

  const opener = mailNavigation(page).getByRole("button", {
    name: "New message",
  });

  await opener.click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await expect(to).toBeFocused();

  // Focus isn't trapped: Shift+Tab from its first control leaves it.
  await composer.getByRole("button", { name: "Discard draft" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(composer).toBeVisible();
  expect(
    await composer.evaluate(
      (dialog) =>
        document.activeElement !== document.body &&
        !dialog.contains(document.activeElement)
    )
  ).toBe(true);

  // Escape out on the page, or a click there, leaves it open.
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Open Your Workers architecture review" })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks\?compose=/u);
  await expect(composer).toBeVisible();

  // Escape in it closes it, and focus goes back to New message.
  await to.focus();
  await page.keyboard.press("Escape");
  await expect(composer).toBeHidden();
  await expect(opener).toBeFocused();
});

test("the phone composer is a full-screen modal that Escape closes", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const opener = page.getByRole("button", { name: "New message" });
  await opener.click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(
    composer.getByRole("combobox", { name: "To recipients" })
  ).toBeFocused();

  // Tab goes round its controls, never out to the page behind.
  for (let step = 0; step < 25; step += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- key presses are steps, taken in order
    await page.keyboard.press("Tab");

    // oxlint-disable-next-line eslint/no-await-in-loop -- checked after each step
    await expect
      .poll(() =>
        composer.evaluate((dialog) => dialog.contains(document.activeElement))
      )
      .toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(composer).toBeHidden();
  await expect(opener).toBeFocused();
});

test("phones go back to the list, and Back opens the conversation again", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "Mobile layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/inbox\/.+/u);

  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // Closing was a page of its own: the system Back gesture returns to the
  // conversation, and once more to the list it opened from.
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/inbox\/.+/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
});

test("Back closes the original message, not the conversation", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Covered once");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open Your Workers architecture review" })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);

  const message = page.locator('[data-message-id="msg_demo_02"]');
  await message.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Show original" }).click();
  const sheet = page.getByRole("dialog", { name: "Original message" });
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(
    /\/inbox\/conv_demo_edgeworks\?original=msg_demo_02$/u
  );

  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);

  // Escape closes it too, to the conversation.
  await message.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Show original" }).click();
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(
    /\/inbox\/conv_demo_edgeworks\?original=msg_demo_02$/u
  );
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);

  // Closing is a step of its own: Back opens the original again.
  await page.goBack();
  await expect(page).toHaveURL(
    /\/inbox\/conv_demo_edgeworks\?original=msg_demo_02$/u
  );
  await expect(sheet).toBeVisible();

  // A direct link has no conversation entry underneath the sheet.
  await page.goto(
    "/mail/mbx_demo_personal/inbox/conv_demo_edgeworks?original=msg_demo_02"
  );
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);
});

test("desktop mail uses navbar navigation and a corner composer", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop layout assertion");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(mailNavigation(page)).toBeVisible();
  await expect(folderButton(page, "Product")).toBeVisible();
  await expect(folderButton(page, "Pitch Decks")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Reading pane" })
  ).toBeVisible();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible({ timeout: 10_000 });
  const box = await composer.boundingBox();
  const { x, y, width, height } = required(box, "the composer's bounds");
  expect(width).toBeLessThanOrEqual(620);
  expect(height).toBeLessThanOrEqual(620);
  expect(x + width).toBeGreaterThan(1000);
  expect(y + height).toBeGreaterThan(650);
});

test("empty composer stops before the send request and sends with just a file", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Client validation is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("recipient@example.test");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .press("Enter");

  let sendRequests = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/messages"
    ) {
      sendRequests += 1;
    }
  });
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.getByText("Add text or a file to the message before sending")
  ).toBeVisible();
  expect(sendRequests).toBe(0);
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Notes"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();

  const sent = page.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      new URL(r.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const response = await sent;
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({ transportState: "submitted" });
  await expect(composer).toHaveCount(0);
});

test("saves a multibyte draft on pagehide when it exceeds the keepalive byte limit", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();

  const body = page
    .getByRole("dialog", { name: "New message" })
    .getByRole("textbox", { name: "Message body" });

  await body.fill("я".repeat(16_000));

  const saved = page.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      new URL(r.url()).pathname.startsWith("/api/mail/drafts/")
  );

  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const response = await saved;
  const payload = response.request().postData() ?? "";
  expect(payload.length).toBeLessThan(60_000);
  expect(Buffer.byteLength(payload)).toBeGreaterThan(65_536);
  expect(response.ok()).toBe(true);
});

test("saves a draft only once something is written, as it is when closed", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);

  const signature = await page.request.put("/api/mail/signature", {
    data: { html: "<p>Best, Sam</p>", text: "Best, Sam" },
  });

  expect(signature.ok()).toBe(true);
  await page.reload();

  const draftSaves: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      new URL(request.url()).pathname.startsWith("/api/mail/drafts/")
    ) {
      draftSaves.push(request.postData() ?? "");
    }
  });

  try {
    // Opening with just the signature and closing writes no draft.
    await page.getByRole("button", { name: "New message" }).click();
    const composer = page.getByRole("dialog", { name: "New message" });
    const body = composer.getByRole("textbox", { name: "Message body" });
    await expect(body).toContainText("Best, Sam");
    await composer.getByRole("button", { name: "Close composer" }).click();
    await expect(composer).toHaveCount(0);

    // Typing and closing at once saves what was typed, not what the editor
    // last reported.
    await page.getByRole("button", { name: "New message" }).click();
    await body.click();
    await page.keyboard.type("Quick note");

    const saved = page.waitForRequest(
      (request) =>
        request.method() === "PUT" &&
        new URL(request.url()).pathname.startsWith("/api/mail/drafts/")
    );

    await composer.getByRole("button", { name: "Close composer" }).click();
    expect((await saved).postData()).toContain("Quick note");
    expect(draftSaves).toHaveLength(1);
  } finally {
    await page.request.put("/api/mail/signature", {
      data: { html: "", text: "" },
    });
  }
});

test("sending before autosave reuses the request after a lost response", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const recipient = composer.getByRole("combobox", { name: "To recipients" });
  const sends: string[] = [];
  // What the server answered: created, then the same send replayed.
  const statuses: number[] = [];
  let saves = 0;
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      new URL(request.url()).pathname.startsWith("/api/mail/drafts/")
    ) {
      saves += 1;
    }
  });
  await page.route("**/api/mail/messages", async (route) => {
    const payload = z
      .object({ requestId: z.string(), draftId: z.string().optional() })
      .parse(route.request().postDataJSON());

    expect(payload.draftId).toBeUndefined();
    sends.push(payload.requestId);
    const response = await route.fetch();
    statuses.push(response.status());

    if (sends.length <= 2) {
      // The server accepted the send, but both the response and the automatic retry were lost.
      await route.fulfill({
        status: 503,
        json: { ok: false, error: { message: "Response lost" } },
      });
    } else {
      await route.fulfill({ response });
    }
  });
  await recipient.fill("grace@example.net");
  await recipient.press("Enter");
  await composer.getByRole("textbox", { name: "Subject" }).fill("Quick send");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Sent before saving.");
  const send = composer.getByRole("button", { name: "Send", exact: true });
  await send.click();
  await expect(page.getByText("Response lost")).toBeVisible();
  // Hiding the page also flushes the autosave, without waiting for its timer.
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await send.click();
  await expect(composer).toHaveCount(0);
  expect(sends).toHaveLength(3);
  expect(statuses).toEqual([201, 200, 200]);
  expect(new Set(sends).size).toBe(1);
  expect(saves).toBe(0);
});

test("autosave keeps later edits after losing a committed save response", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort();
    },
    { times: 1 }
  );
  await body.fill("Early draft");
  await expect(
    page.getByText("Could not save the draft", { exact: true })
  ).toBeVisible();

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.startsWith("/api/mail/drafts/") &&
      (response.request().postData() ?? "").includes("Later edits")
  );

  await body.fill("Later edits");

  const { draft } = z
    .object({ draft: z.object({ version: z.number(), bodyText: z.string() }) })
    .parse(await (await saved).json());

  expect(draft.version).toBe(2);
  expect(draft.bodyText.trim()).toBe("Later edits");
});

test("a rejected send after switching mailboxes saves the original draft", async ({
  page,
}, info) => {
  test.skip(
    info.project.name !== "desktop",
    "Switches mailbox through the desktop sidebar"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "keep.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Keep this attachment"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  await to.fill("grace@example.net");
  await to.press("Enter");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Keep this after switching");
  let release = () => {};

  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route("**/api/mail/messages", async (route) => {
    await hold;
    await route.fulfill({
      status: 400,
      json: {
        ok: false,
        error: { code: "BAD_REQUEST", message: "Delivery refused" },
      },
    });
  });

  const pending = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const sent = (await pending).postDataJSON();
  expect(sent).not.toHaveProperty("draftId");
  expect(sent).toMatchObject({ to: ["grace@example.net"] });
  await folderButton(page, "Customer care").click();
  await expect(composer).toHaveCount(0);
  release();
  await expect(
    page.getByText("Delivery refused", { exact: true })
  ).toBeVisible();
  await expect(page.getByText("Message saved in Drafts.")).toBeVisible();

  const response = await page.request.get(
    "/api/mail/drafts?mailboxId=mbx_demo_personal"
  );

  const { drafts } = z
    .object({
      drafts: z.array(
        z.object({
          to: z.array(z.string()),
          bodyText: z.string(),
          attachments: z.array(z.object({ filename: z.string() })),
        })
      ),
    })
    .parse(await response.json());

  expect(drafts).toContainEqual({
    to: ["grace@example.net"],
    bodyText: expect.stringContaining("Keep this after switching"),
    attachments: [{ filename: "keep.txt" }],
  });
});

test("two reply boxes keep the first saved reply", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Intro: design systems meetup/u })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_meetup$/u);
  const other = await context.newPage();
  await other.goto(page.url());

  const openReply = (tab: Page) =>
    tab
      .getByRole("button", { name: /^Reply/u })
      .last()
      .click();

  await openReply(page);
  await openReply(other);

  const save = async (tab: Page, body: string) => {
    const response = tab.waitForResponse(
      (r) =>
        r.request().method() === "PUT" &&
        new URL(r.url()).pathname.startsWith("/api/mail/drafts/")
    );

    await tab.getByRole("textbox", { name: "Reply" }).fill(body);

    return (await response).status();
  };

  expect(await save(page, "First window's reply")).toBe(200);
  expect(await save(other, "Second window's reply")).toBe(409);
  await expect(other.getByRole("textbox", { name: "Reply" })).toHaveText(
    "Second window's reply"
  );
  await other
    .getByRole("button", { name: "Discard reply", exact: true })
    .click();
  await other
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
  await expect(other.getByRole("textbox", { name: "Reply" })).toHaveText(
    "First window's reply"
  );
  await other
    .getByRole("button", { name: "Discard reply", exact: true })
    .click();
  await other
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
  await expect(other.getByRole("textbox", { name: "Reply" })).toHaveCount(0);
});

test("reopens a cached conversation while its saved reply refreshes", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, "Desktop reader and list are shown together");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  const draftUrl = `/api/mail/drafts/drf_${crypto.randomUUID()}?mailboxId=mbx_demo_personal`;

  const saved = await page.request.put(draftUrl, {
    data: {
      kind: "reply",
      sourceEmailId: "msg_demo_03",
      conversationId: "conv_demo_maya",
      expectedVersion: 0,
      replyMode: "reply",
      bodyText: "My first reply",
      editorHtml: "<p>My first reply</p>",
    },
  });

  expect(saved.ok()).toBe(true);
  const draftLists: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/mail/drafts") {
      draftLists.push(request.url());
    }
  });
  const path = "/mail/mbx_demo_personal/inbox/conv_demo_maya";

  const reply = (tab: Page) =>
    tab.getByRole("textbox", { name: "Reply", exact: true });

  await page.goto(path);
  await expect(reply(page)).toHaveText("My first reply");
  await page.getByRole("button", { name: "Close reading pane" }).click();
  const other = await context.newPage();
  await other.goto(path);
  await expect(reply(other)).toHaveText("My first reply");

  const autosave = other.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      new URL(r.url()).pathname === draftUrl.split("?")[0]
  );

  await reply(other).fill("Revised in the other window");
  expect((await autosave).ok()).toBe(true);

  // Hold the refresh. The cached message and reply box already occupy their places.
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    "**/api/mail/conversations/conv_demo_maya?*",
    async (route) => {
      await held;
      await route.continue();
    }
  );
  await page
    .getByRole("button", { name: "Open Friday launch checklist" })
    .click();
  const article = page.getByRole("article");

  const heading = article.getByRole("heading", {
    name: "Friday launch checklist",
  });

  await expect(heading).toBeVisible();
  await expect(
    article.getByText("My first reply", { exact: true })
  ).toBeVisible();
  const titleBox = await heading.boundingBox();
  release();
  await expect(reply(page)).toHaveText("Revised in the other window");
  expect(await heading.boundingBox()).toEqual(titleBox);
  expect(draftLists).toEqual([]);
  await other.close();
  await page.request.delete(draftUrl);
});

test("sending waits for the first draft save in flight", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  let releaseSave = () => {};

  const hold = new Promise<void>((resolve) => {
    releaseSave = resolve;
  });

  const firstSave = page.waitForRequest(
    (request) =>
      request.method() === "PUT" &&
      new URL(request.url()).pathname.startsWith("/api/mail/drafts/")
  );

  await page.route(
    "**/api/mail/drafts/**",
    async (route) => {
      await hold;
      await route.continue();
    },
    { times: 1 }
  );
  const recipient = composer.getByRole("combobox", { name: "To recipients" });
  await recipient.fill("grace@example.net");
  await recipient.press("Enter");
  await composer
    .getByRole("textbox", { name: "Subject" })
    .fill("Draft in flight");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Ready to send.");
  const draftId = new URL((await firstSave).url()).pathname.split("/").at(-1);

  const outgoing = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  releaseSave();
  expect((await outgoing).postDataJSON()).toMatchObject({
    draftId,
    draftVersion: 1,
  });
  await expect(composer).toHaveCount(0);

  const response = await page.request.get(
    "/api/mail/drafts?mailboxId=mbx_demo_personal"
  );

  expect(response.ok()).toBe(true);

  const { drafts } = z
    .object({ drafts: z.array(z.object({ id: z.string() })) })
    .parse(await response.json());

  expect(drafts).not.toContainEqual({ id: draftId });
});

test("bulk discard keeps the newer revision and discards the unchanged draft", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/mbx_demo_personal$/u);

  const path = () =>
    `/api/mail/drafts/drf_${crypto.randomUUID()}?mailboxId=mbx_demo_personal`;

  const first = path();
  const second = path();

  const save = (
    url: string,
    subject: string,
    bodyText: string,
    expectedVersion: number
  ) =>
    page.request.put(url, {
      data: { kind: "compose", subject, bodyText, expectedVersion },
    });

  expect((await save(first, "Changed note", "First revision", 0)).ok()).toBe(
    true
  );
  expect((await save(second, "Disposable note", "Other draft", 0)).ok()).toBe(
    true
  );
  await page.goto("/mail/mbx_demo_personal/drafts");
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await selectConversations(page, ["Changed note", "Disposable note"]);
  expect((await save(first, "Updated note", "Newer revision", 1)).ok()).toBe(
    true
  );

  // Creating a draft announces a list refresh to the other session.
  const third = path();
  expect((await save(third, "Another draft", "New note", 0)).ok()).toBe(true);
  await expect(
    page.getByRole("button", { name: "Deselect Updated note" })
  ).toBeVisible();

  const discard = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/mail/drafts/discard"
  );

  await page.getByRole("button", { name: "Discard selected drafts" }).click();
  expect((await discard).postDataJSON().drafts).toHaveLength(2);
  await expect(page.getByText(/1 of 2 drafts discarded/u)).toBeVisible();
  expect(await (await page.request.get(first)).json()).toMatchObject({
    draft: { version: 2, bodyText: "Newer revision" },
  });
  expect((await page.request.get(second)).status()).toBe(404);
  await page.request.delete(first);
  await page.request.delete(third);
});

test("opens a saved reply whose parent is on an earlier page", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/mbx_demo_personal$/u);

  const path = `/api/mail/drafts/drf_${crypto.randomUUID()}?mailboxId=mbx_demo_personal`;

  const saved = await page.request.put(path, {
    data: {
      expectedVersion: 0,
      kind: "reply",
      subject: "Continue review",
      bodyText: "Still editing",
      editorHtml: "<p>Still editing</p>",
      conversationId: "conv_demo_launch",
      sourceEmailId: "msg_demo_01",
      replyMode: "reply",
      to: ["kai@lumen.example"],
    },
  });

  expect(saved.ok()).toBe(true);
  // Keep the two-message seed and use the real server's pagination.
  await page.route("**/api/mail/conversations/conv_demo_launch?*", (route) => {
    const url = new URL(route.request().url());
    url.searchParams.set("limit", "1");

    return route.continue({ url: url.href });
  });
  await page.goto("/mail/mbx_demo_personal/drafts");
  await page.getByRole("button", { name: /^Open Continue review/u }).click();
  const editor = page.getByRole("textbox", { name: "Reply", exact: true });
  await expect(editor).toHaveText("Still editing");
  await expect(editor).toBeEditable();
  await expect(
    page.getByRole("button", { name: "Load earlier messages" })
  ).toBeVisible();
  await expect(page.locator('[data-message-id="msg_demo_01"]')).toHaveCount(0);
  await page.request.delete(path);
});

test("reopens a draft from Drafts with what was last saved", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);

  const subject = `Reopened ${Date.now()}`;
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });

  const closeAndSave = async () => {
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.startsWith("/api/mail/drafts/")
    );

    await composer.getByRole("button", { name: "Close composer" }).click();
    expect((await saved).ok()).toBe(true);
    await expect(composer).toHaveCount(0);
  };

  await page.getByRole("button", { name: "New message" }).click();
  await composer.getByPlaceholder("Subject").fill(subject);
  await body.click();
  await page.keyboard.type("First version");
  await closeAndSave();

  // Closed, not sent: it opens again from Drafts.
  const unread = page.getByRole("button", { name: "Unread", exact: true });
  await unread.click();
  await folderButton(page, "Drafts").click();
  await expect(unread).toHaveCount(0);

  const row = page.getByRole("button", {
    name: new RegExp(`^Open ${subject}`, "u"),
  });

  await row.click();
  await expect(body).toContainText("First version");
  await body.click();
  await page.keyboard.press("End");
  await page.keyboard.type(", then more");
  await closeAndSave();

  // And again, with the later text, and still saving.
  await row.click();
  await expect(body).toContainText("First version, then more");
  await body.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" and the end");
  await closeAndSave();

  await row.click();
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog", { name: "Discard this draft?" })
    .getByRole("button", { name: "Discard draft" })
    .click();
  await expect(composer).toHaveCount(0);
  await folderButton(page, "Inbox").click();
  await expect(unread).toHaveAttribute("aria-pressed", "true");
});

test("acts on an open conversation where it is now, after a teammate moved it", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The reader bar is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Your Workers architecture review/u })
    .click();
  await expect(
    page.getByRole("heading", { name: "Your Workers architecture review" })
  ).toBeVisible();

  // Someone else moves it to Trash while it is open here.
  const moved = await page.request.patch(
    "/api/mail/conversations/bulk?mailboxId=mbx_demo_personal",
    {
      data: {
        type: "update",
        conversationIds: ["conv_demo_edgeworks"],
        sourceFolderId: "inbox",
        update: { mailboxState: "trash" },
      },
    }
  );

  expect(moved.ok()).toBe(true);

  // The bar follows it to Trash, and Restore acts there.
  const restore = page.getByRole("button", { name: "Restore conversation" });
  await expect(restore).toBeVisible();
  await restore.click();
  await expect
    .poll(async () => {
      const response = await page.request.get(
        "/api/mail/conversations/conv_demo_edgeworks?mailboxId=mbx_demo_personal"
      );

      return z.object({ mailboxState: z.string() }).parse(await response.json())
        .mailboxState;
    })
    .toBe("active");
  await expect(
    page.getByText("Conversation was not changed because its folder changed.")
  ).toHaveCount(0);
});

test("a slow mailbox switch respects a later folder click", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "The desktop sidebar shows both mailboxes");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const nav = mailNavigation(page);
  const path = "**/api/mail/mailboxes/mbx_demo_support/folders";
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(path, async (route) => {
    await held;
    await route.continue();
  });
  const received = page.waitForResponse(path);
  await nav.getByRole("button", { name: /^Customer care/u }).click();
  await expect(page).toHaveURL(/\/mbx_demo_support$/u);
  await nav
    .getByRole("button", { name: /^Sent\b/u })
    .first()
    .click();
  const personalSent = /\/mbx_demo_personal\/sent$/u;
  await expect(page).toHaveURL(personalSent);
  release();
  await received;
  await expect(
    page.getByRole("heading", { name: "Sent" }).first()
  ).toBeVisible();
  await expect(page).toHaveURL(personalSent);
});

test("keeps several mailboxes open in the sidebar", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The sidebar tree is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const nav = mailNavigation(page);

  const expandSupport = nav.getByRole("button", {
    name: "Expand Customer care",
  });

  await expect(expandSupport).toHaveAttribute("aria-expanded", "false");
  await expandSupport.click();

  // Both mailboxes list their folders; the personal one stays the active one.
  await expect(
    nav.getByRole("button", { name: "Collapse Customer care" })
  ).toHaveAttribute("aria-expanded", "true");
  await expect(
    nav.getByRole("button", { name: /^Sam Brooks/u })
  ).toHaveAttribute("aria-current", "true");
  await expect(nav.getByText("support@demo.example")).toBeVisible();
  await expect(nav.getByRole("button", { name: /^Inbox/u })).toHaveCount(2);

  // A folder of the other open mailbox switches to it without closing the first.
  await nav
    .getByRole("button", { name: /^Inbox/u })
    .nth(1)
    .click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support$/u);
  await expect(nav.getByRole("button", { name: /^Inbox/u })).toHaveCount(2);

  // Open mailboxes are remembered on this device.
  await page.reload();
  await expect(nav.getByRole("button", { name: /^Inbox/u })).toHaveCount(2);
});

test("shared mailbox reads only visible messages and shows every viewer", async ({
  page,
  browser,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop visibility behavior");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();

  const supportMailbox = mailNavigation(page).getByRole("button", {
    name: /^Customer care/u,
  });

  await expect(supportMailbox).toBeVisible();
  await expect(
    supportMailbox.getByLabel("3 unread in Customer care")
  ).toBeVisible();
  await supportMailbox.click();

  await page.route(
    "**/api/mail/conversations/conv_demo_customer3?*",
    async (route) => {
      const response = await route.fetch();

      const body = conversationBodySchema.parse(await response.json());

      const first = body.messages.find(
        (message) => message.id === "msg_demo_10"
      );

      if (first) {
        first.bodyText = Array.from(
          { length: 80 },
          (_, index) => `Visible message line ${index + 1}`
        ).join("\n");
      }

      await route.fulfill({ response, json: body });
    }
  );

  let firstMessageReadAttempts = 0;
  await page.route("**/api/mail/messages/msg_demo_10/read?*", async (route) => {
    firstMessageReadAttempts += 1;

    if (firstMessageReadAttempts === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { message: "Temporary read failure" },
        }),
      });

      return;
    }

    await route.continue();
  });

  const readMessageIds = new Set<string>();
  page.on("request", (request) => {
    if (request.method() !== "PATCH") return;

    const match = new URL(request.url()).pathname.match(
      /\/api\/mail\/messages\/([^/]+)\/read$/u
    );

    const messageId = match?.[1];

    if (
      messageId &&
      readChangeSchema.safeParse(request.postDataJSON()).data?.isRead === true
    ) {
      readMessageIds.add(messageId);
    }
  });

  await page
    .getByRole("button", { name: "Open Shared inbox notifications" })
    .click();

  const archiveButton = page.getByRole("button", {
    name: "Archive conversation",
  });

  await archiveButton.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
    "Archive conversation"
  );
  await expect
    .poll(() => firstMessageReadAttempts, { timeout: 5000 })
    .toBeGreaterThanOrEqual(2);
  await expect.poll(() => readMessageIds.has("msg_demo_10")).toBe(true);
  // oxlint-disable-next-line landmines/no-fixed-sleep -- a read that never comes has no event to wait for
  await page.waitForTimeout(700);
  expect(readMessageIds.has("msg_demo_11")).toBe(false);
  const firstMessage = page.locator('[data-message-id="msg_demo_10"]');
  const viewedBy = firstMessage.getByText("Viewed by Sam Brooks");
  await expect(viewedBy).toBeVisible();
  await expect(
    firstMessage.getByRole("button", { name: "Reply to this message" })
  ).toBeVisible();

  const mayaContext = await browser.newContext({
    baseURL: new URL(page.url()).origin,
  });

  const mayaPage = await mayaContext.newPage();
  await mayaPage.goto("/");

  const loginStatus = await mayaPage.evaluate(async () => {
    const response = await fetch("/api/auth/mock/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "usr_demo_member" }),
    });

    return response.status;
  });

  expect(loginStatus).toBe(200);
  await mayaPage.goto("/mail/mbx_demo_support");
  await mayaPage
    .getByRole("button", { name: "Open Shared inbox notifications" })
    .click();
  await expect(
    mayaPage.locator('[data-message-id="msg_demo_10"]').getByText(/Maya Chen/u)
  ).toBeVisible();
  await mayaContext.close();

  await expect(
    firstMessage.getByText("Viewed by Sam Brooks and Maya Chen")
  ).toBeVisible({ timeout: 10_000 });

  await page
    .locator('[data-message-id="msg_demo_11"]')
    .scrollIntoViewIfNeeded();
  await expect.poll(() => readMessageIds.has("msg_demo_11")).toBe(true);
  await page
    .getByRole("button", { name: "Mark conversation as unread" })
    .click();

  const unreadConversation = page.getByRole("button", {
    name: "Open Shared inbox notifications",
  });

  await expect(unreadConversation).toBeVisible();
  await expect(
    unreadConversation.locator("..").getByLabel("1 unread messages")
  ).toBeVisible();
});

test("closes the mailbox composer when switching mailboxes", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Composer routing is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Pinned draft");

  await mailNavigation(page)
    .getByRole("button", { name: /^Customer care/u })
    .click();

  await expect(page).toHaveURL(/\/mail\/mbx_demo_support$/u);
  await expect(composer).toHaveCount(0);
  await page.getByRole("button", { name: "New message" }).click();
  const supportComposer = page.getByRole("dialog", { name: "New message" });
  await expect(
    supportComposer.getByText("From support@demo.example")
  ).toBeVisible();
  await expect(
    supportComposer.getByRole("textbox", { name: "Message body" })
  ).toHaveText("");
});

test("composer formats, autocompletes recipients, and uploads files immediately", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });

  const recipient = composer.getByRole("combobox", { name: "To recipients" });
  await recipient.fill("kai");
  // The suggestion list is a popup outside the composer's DOM.
  const suggestion = page.getByRole("option", { name: /Kai Lindqvist/u });
  await expect(suggestion).toBeVisible();
  await suggestion.click();
  await expect(
    composer.getByText("Kai Lindqvist", { exact: true })
  ).toBeVisible();

  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.pressSequentially("# Heading");
  await expect(body.locator("h1")).toHaveCount(0);
  await expect(body).toContainText("# Heading");
  await body.fill("Formatted message");
  await body.press("ControlOrMeta+a");
  await composer.getByRole("button", { name: "Bold" }).click();
  await expect(body.locator("strong")).toHaveText("Formatted message");

  const uploadCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/mail/uploads?") &&
      response.status() === 201
  );

  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("composer upload"),
  });
  await uploadCreated;
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();

  const inlineUploadCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/mail/uploads?") &&
      response.status() === 201
  );

  await composer.locator('input[type="file"][accept]').setInputFiles({
    name: "pixel.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", "base64"),
  });
  await inlineUploadCreated;
  await expect(composer.locator('img[alt="pixel.png"]')).toBeVisible();
  await expect(composer.getByText("Inline", { exact: true })).toBeVisible();

  const droppedUploadCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/mail/uploads?") &&
      response.status() === 201
  );

  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();

    const png = atob(
      "iVBORw0KGgoAAAANSUhEUgAAAGQAAABkCAYAAABw4pVUAAAACXBIWXMAAAPoAAAD6AG1e1JrAAABpUlEQVR4nO2RUQnAQBSAXpzFuf6sy/Z9FhAeChbQeZ/zbXC2YIdsCLBDNgTYIRsC7JANAXbIhgA7ZEOAHbIhwA7ZEGCHbAiwQzYE2CEbAuyQDQF2yIYAO2RDgB2yIcAO2RBgh2wIsEM2BNghGwLskA0BdsiGADtkQ4AdsiHADtkQYIdsCLBDNgTYIRsC7JANAXbIhgA7ZEOAHbIhwA7ZEGCHbAiwQzYE2CEbAuyQDQF2yIYAO2RDgB2yIcAO2RBgh2wIsEM2BNghGwLskA0BdsiGADtkQ4AdsiHADtkQYIdsCLBDNgTYIRsC7JANAXbIhgA7ZEOAHbIhwA7ZEGCHbAiwQzYE2CEbAuyQDQF2yIYAO2RDgB2yIcAO2RBgh2wIsEM2BNghGwLskA0BdsiGADtkQ4AdsiHADtkQYIdsCLBDNgTYIRsC7JANAXbIhgA7ZEOAHbIhwA7ZEGCHbAiwQzYE2CEbAuyQDQF2yIYAO2RDgB2yIcAO2RBgh2wIsEM2BNghGwLskA0BdsiGADtkQ4AdsiHADtkQYIdsCLBDNgTYIRsyFz+rwWe8YrA/egAAAABJRU5ErkJggg=="
    );

    transfer.items.add(
      new File(
        [Uint8Array.from(png, (character) => character.charCodeAt(0))],
        "dropped.png",
        { type: "image/png" }
      )
    );

    return transfer;
  });

  const dropOverlay = composer.getByText(
    "Drop images into the message · other files attach below",
    { exact: true }
  );

  const editorDropSurface = composer.locator("[data-composer-editor-surface]");
  await editorDropSurface.dispatchEvent("dragenter", { dataTransfer });
  await expect(dropOverlay).toBeVisible();
  await editorDropSurface.dispatchEvent("drop", { dataTransfer });
  await droppedUploadCreated;
  await expect(dropOverlay).toHaveCount(0);
  const droppedImage = composer.locator('img[alt="dropped.png"]');
  await expect(droppedImage).toBeVisible();
  await expect(droppedImage).not.toHaveClass(/ProseMirror-selectednode/u);
  await expect
    .poll(() => droppedImage.evaluate((image) => image.closest("p")?.tagName))
    .toBe("P");
  await expect(body).toBeFocused();
  await expect
    .poll(() =>
      droppedImage.evaluate((image) => {
        const selection = window.getSelection();
        const parent = image.closest("p");
        let wrapper: Node | null = image;

        while (wrapper?.parentNode && wrapper.parentNode !== parent) {
          wrapper = wrapper.parentNode;
        }

        if (
          !parent ||
          !selection?.isCollapsed ||
          selection.anchorNode !== parent
        ) {
          return false;
        }

        const imageIndex = Array.prototype.indexOf.call(
          parent.childNodes,
          wrapper
        );

        return selection.anchorOffset === imageIndex + 1;
      })
    )
    .toBe(true);

  const pastedUploadCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/mail/uploads?") &&
      response.status() === 201
  );

  await body.evaluate((editor) => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "Pasted caption");
    transfer.items.add(
      new File([new Uint8Array([137, 80, 78, 71])], "pasted.png", {
        type: "image/png",
      })
    );
    editor.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer,
      })
    );
  });
  await pastedUploadCreated;
  await expect(body).toContainText("Pasted caption");
  await expect(composer.locator('img[alt="pasted.png"]')).toBeVisible();
  await expect(page).toHaveURL(/\/mail\//u);
});

test("retries upload finalization without uploading the file again", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop composer lifecycle");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  let contentUploads = 0;
  let completions = 0;
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());

    if (request.method() === "PUT" && pathname.startsWith(LOCAL_S3_PATH)) {
      contentUploads += 1;
    }
  });
  await page.route("**/api/mail/uploads/*/complete?**", async (route) => {
    completions += 1;

    if (completions === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "UNAVAILABLE", message: "Response was lost" },
        }),
      });

      return;
    }

    await route.continue();
  });

  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "finalize-retry.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("upload once"),
  });

  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  expect(contentUploads).toBe(1);
  expect(completions).toBe(2);
  await composer.getByRole("button", { name: "Close composer" }).click();
});

test("places a large linked attachment in the message and lets it move with the text", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.pressSequentially("Before");
  await body.press("Enter");
  await body.pressSequentially("After");

  let releaseUpload = () => {};

  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });

  await page.route(`**${LOCAL_S3_PATH}**`, async (route) => {
    await uploadGate;
    await route.continue();
  });

  const filename = "quarterly-video.mp4";
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: filename,
    mimeType: "video/mp4",
    buffer: Buffer.alloc(4_000_000, 1),
  });
  const linkedAttachment = composer.locator("[data-linked-attachment-node]");
  await expect(linkedAttachment).toBeVisible();
  await expect(linkedAttachment).toContainText(filename);
  await expect(linkedAttachment).toContainText("Uploading");
  await expect
    .poll(() =>
      linkedAttachment.evaluate((attachment) =>
        attachment.parentElement?.classList.contains("ProseMirror-selectednode")
      )
    )
    .toBe(false);
  await expect
    .poll(() =>
      linkedAttachment.evaluate((attachment) => {
        const selection = window.getSelection();
        const parent = attachment.closest("p");
        let wrapper: Node | null = attachment;

        while (wrapper?.parentNode && wrapper.parentNode !== parent) {
          wrapper = wrapper.parentNode;
        }

        if (
          !parent ||
          !selection?.isCollapsed ||
          selection.anchorNode !== parent
        ) {
          return false;
        }

        const attachmentIndex = Array.prototype.indexOf.call(
          parent.childNodes,
          wrapper
        );

        return selection.anchorOffset === attachmentIndex + 1;
      })
    )
    .toBe(true);

  releaseUpload();
  await expect(linkedAttachment).toContainText("30-day link");
  await expect(composer.getByText(filename, { exact: true })).toHaveCount(1);

  await composer.getByRole("button", { name: "Undo" }).click();
  await expect(linkedAttachment).toHaveCount(0);
  await composer.getByRole("button", { name: "Redo" }).click();
  await expect(linkedAttachment).toContainText(filename);

  const attachmentIndex = () =>
    body.evaluate((editor) =>
      Array.from(editor.children).findIndex((child) =>
        child.querySelector("[data-linked-attachment-node]")
      )
    );

  const indexBeforeDrag = await attachmentIndex();
  const firstParagraph = body.locator("p").first();
  await linkedAttachment.dragTo(firstParagraph);
  await expect.poll(attachmentIndex).not.toBe(indexBeforeDrag);

  await linkedAttachment
    .getByRole("button", { name: `Remove ${filename}` })
    .click();
  await expect(linkedAttachment).toHaveCount(0);

  await composer.getByRole("button", { name: "Undo" }).click();
  await expect(linkedAttachment).toBeVisible();
  await expect(linkedAttachment).toContainText(filename);

  await linkedAttachment
    .getByRole("button", { name: `Remove ${filename}` })
    .click();
  await expect(linkedAttachment).toHaveCount(0);

  const cleanup = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      response.url().includes("/api/mail/uploads/") &&
      response.status() === 200
  );

  await composer.getByRole("button", { name: "Close composer" }).click();
  await cleanup;
});

test("keeps an attachment position when preflight changes it into a link", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.pressSequentially("Before");
  await body.press("Enter");
  await body.pressSequentially("After");

  let preflightCount = 0;
  await page.route("**/api/mail/attachment-preflight", async (route) => {
    const request = z
      .object({ attachments: z.array(z.object({ uploadId: z.string() })) })
      .parse(route.request().postDataJSON());

    preflightCount += 1;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        externalizedAttachments: preflightCount > 1 ? 1 : 0,
        linkedForwardedIds: [],
        linkedUploadIds:
          preflightCount > 1
            ? request.attachments.map((attachment) => attachment.uploadId)
            : [],
      }),
    });
  });

  const filename = "positioned.txt";
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: filename,
    mimeType: "text/plain",
    buffer: Buffer.from("positioned attachment"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  await expect(composer.locator("[data-linked-attachment-node]")).toHaveCount(
    0
  );
  await expect.poll(() => preflightCount).toBe(1);

  await body.press("ControlOrMeta+Home");
  await body.pressSequentially("Changed ");
  const linkedAttachment = composer.locator("[data-linked-attachment-node]");
  await expect(linkedAttachment).toContainText(filename);
  await expect
    .poll(() =>
      linkedAttachment.evaluate(
        (attachment) => attachment.closest("p")?.textContent ?? ""
      )
    )
    .toContain("After");

  await composer.getByRole("button", { name: "Close composer" }).click();
});

test("previews a large inline image as the link that will be sent", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("karri@example.com");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .press("Enter");
  await composer
    .getByRole("textbox", { name: "Subject" })
    .fill("Large inline preview");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("See image.");

  const filename = "large-inline.png";
  await composer.locator('input[type="file"][accept]').setInputFiles({
    name: filename,
    mimeType: "image/png",
    buffer: Buffer.alloc(4_000_000, 1),
  });

  const linkedImage = composer
    .locator("[data-linked-attachment-node]")
    .filter({ hasText: filename });

  await expect(linkedImage).toContainText("30-day link");
  await expect(composer.locator(`img[alt="${filename}"]`)).toHaveCount(0);
  await expect(composer.getByText(filename, { exact: true })).toHaveCount(1);

  const requestPromise = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const request = await requestPromise;

  const payload = z
    .object({
      attachments: z.array(
        z.object({ disposition: z.string(), contentId: z.string().optional() })
      ),
    })
    .parse(request.postDataJSON());

  expect(payload.attachments).toEqual([
    expect.objectContaining({ disposition: "attachment" }),
  ]);
  expect(payload.attachments[0]).not.toHaveProperty("contentId");
  await expect(composer).toHaveCount(0);
});

test("counts only the files the message holds against its limits", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const fileInput = composer.locator('input[type="file"]:not([accept])');
  const filename = "undo-reserved-video.mp4";

  await fileInput.setInputFiles({
    name: filename,
    mimeType: "video/mp4",
    buffer: Buffer.alloc(4_000_000, 1),
  });
  const linkedAttachment = composer.locator("[data-linked-attachment-node]");
  await expect(linkedAttachment).toContainText("30-day link");
  await linkedAttachment
    .getByRole("button", { name: `Remove ${filename}` })
    .click();
  await expect(linkedAttachment).toHaveCount(0);

  await fileInput.setInputFiles(
    Array.from({ length: 10 }, (_, index) => ({
      name: `replacement-${index + 1}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from(`replacement ${index + 1}`),
    }))
  );
  // The removed file isn't the message's any more, so ten more fit.
  await expect(composer.getByText("Attached", { exact: true })).toHaveCount(10);

  // Undo takes the ten out again, and then brings the removed file back;
  // history can't hold both at once, so undo never goes over the limit.
  await composer.getByRole("button", { name: "Undo" }).click();
  await expect(composer.getByText("Attached", { exact: true })).toHaveCount(0);
  await composer.getByRole("button", { name: "Undo" }).click();
  await expect(linkedAttachment).toBeVisible();
  await composer.getByRole("button", { name: "Close composer" }).click();
});

test("does not discard submitted uploads while send is in flight", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("karri@example.com");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .press("Enter");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Submission ownership");
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "claimed.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("claimed upload"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();

  let releaseSend = () => {};

  const sendGate = new Promise<void>((resolve) => {
    releaseSend = resolve;
  });

  await page.route("**/api/mail/messages", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();

      return;
    }

    await sendGate;
    await route.continue();
  });

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    composer.getByRole("combobox", { name: "To recipients" })
  ).toBeDisabled();
  await expect(
    composer.getByRole("textbox", { name: "Subject" })
  ).toBeDisabled();
  await expect(
    composer.getByRole("textbox", { name: "Message body" })
  ).toHaveAttribute("contenteditable", "false");
  await expect(
    composer.getByRole("button", { name: "Add attachments" })
  ).toBeDisabled();

  const preventedFileDrop = await composer.evaluate((dialog) => {
    const form = dialog.querySelector("form");

    if (!form) throw new Error("The composer has no form");
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(["ignored"], "ignored.txt", {
        type: "text/plain",
      })
    );

    const dragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });

    const drop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });

    form.dispatchEvent(dragOver);
    form.dispatchEvent(drop);

    return dragOver.defaultPrevented && drop.defaultPrevented;
  });

  expect(preventedFileDrop).toBe(true);
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toBeVisible();
  await expect(
    page.getByText("Wait for the message to finish sending", { exact: true })
  ).toBeVisible();

  releaseSend();
  await expect(composer).toHaveCount(0);
});

test("retries a transient send with the same request id", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop composer lifecycle");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("karri@example.com");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .press("Enter");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Idempotent retry");

  const requestIds: string[] = [];
  await page.route("**/api/mail/messages", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();

      return;
    }

    requestIds.push(
      z.object({ requestId: z.string() }).parse(route.request().postDataJSON())
        .requestId
    );

    if (requestIds.length === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({
          ok: false,
          error: { code: "UNAVAILABLE", message: "Try again" },
        }),
      });

      return;
    }

    await route.continue();
  });

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer).toHaveCount(0);
  expect(requestIds).toHaveLength(2);
  expect(requestIds[1]).toBe(requestIds[0]);
});

test("sends an attachment using its completed delivery check", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("karri@example.com");
  await to.press("Enter");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("See notes");
  let checks = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/attachment-preflight")) checks++;
  });

  const checked = page.waitForResponse(
    (response) =>
      response.url().endsWith("/attachment-preflight") && response.ok()
  );

  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "notes.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("notes"),
  });
  await checked;
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();

  const sent = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/mail/messages") &&
      response.request().method() === "POST"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  expect((await sent).status()).toBe(201);
  expect(checks).toBe(1);
});

test("cancels final attachment preflight when composer unmounts", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop composer lifecycle");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("karri@example.com");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .press("Enter");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Do not send after close");

  const checked = page.waitForResponse(
    (response) =>
      response.url().endsWith("/attachment-preflight") && response.ok()
  );

  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "cancelled-preflight.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("cancelled preflight"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();

  await checked;

  let releasePreflight = () => {};

  const preflightGate = new Promise<void>((resolve) => {
    releasePreflight = resolve;
  });

  let markPreflightStarted = () => {};

  const preflightStarted = new Promise<void>((resolve) => {
    markPreflightStarted = resolve;
  });

  await page.route("**/api/mail/attachment-preflight", async (route) => {
    markPreflightStarted();
    await preflightGate;
    await route.continue().catch(() => {});
  });
  let sendRequests = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/messages"
    ) {
      sendRequests += 1;
    }
  });

  // The body changed after preview; sending needs a fresh check.
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Do not mail after close");
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await preflightStarted;

  const saved = page.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      new URL(r.url()).pathname.startsWith("/api/mail/drafts/")
  );

  await mailNavigation(page)
    .getByRole("button", { name: /^Customer care/u })
    .click();
  await expect(composer).toHaveCount(0);
  releasePreflight();

  const response = await saved;
  expect(new URL(response.url()).searchParams.get("mailboxId")).toBe(
    "mbx_demo_personal"
  );
  expect(await response.json()).toMatchObject({
    ok: true,
    draft: {
      bodyText: "Do not mail after close",
      attachments: [
        expect.objectContaining({ filename: "cancelled-preflight.txt" }),
      ],
    },
  });
  expect(sendRequests).toBe(0);
});

test("keeps the composer open until its attachment can be saved in Drafts", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const subject = `Keep the receipt ${Date.now()}`;
  await composer.getByRole("textbox", { name: "Subject" }).fill(subject);
  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(`**${LOCAL_S3_PATH}**`, async (route) => {
    await held;
    await route.continue();
  });

  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    "base64"
  );

  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: "receipt.png",
    mimeType: "image/png",
    buffer: bytes,
  });
  await expect(
    composer.getByText("receipt.png", { exact: true })
  ).toBeVisible();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(
    page.getByText("Wait for attachments to finish uploading before closing")
  ).toBeVisible();
  await expect(composer).toBeVisible();
  release();
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  await page.goto("/mail/mbx_demo_personal/drafts");
  await page
    .getByRole("button", { name: `Open ${subject} from (no recipients)` })
    .click();
  await expect(
    composer.getByText("receipt.png", { exact: true })
  ).toBeVisible();

  const id = required(
    new URL(page.url()).searchParams.get("compose"),
    "the opened draft id"
  );

  const query = "?mailboxId=mbx_demo_personal";
  const response = await page.request.get(`/api/mail/drafts/${id}${query}`);

  const { draft } = z
    .object({
      draft: z.object({
        attachments: z.tuple([z.object({ uploadId: z.string() })]),
      }),
    })
    .parse(await response.json());

  const file = await page.request.get(
    `/api/mail/drafts/files/${draft.attachments[0].uploadId}${query}`
  );

  expect(await file.body()).toEqual(bytes);
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard draft" })
    .click();
});

test("prints the displayed rich text of a sent message with translation off", async ({
  page,
}) => {
  // Before the demo opens: the list may load this conversation right away.
  await page.route(
    "**/api/mail/conversations/conv_demo_launch?*",
    async (route) => {
      const response = await route.fetch();
      const body = conversationBodySchema.parse(await response.json());

      const sent = required(
        body.messages.find((message) => message.id === "msg_demo_07"),
        "seeded reply"
      );

      sent.bodyHtml =
        '<p>Project <strong>report</strong></p><a href="https://example.org/report.pdf">Download report</a>';
      sent.bodyText = "Project report. Download report";
      sent.quotedText = "Original budget < €300";
      sent.hasSeparateHtmlQuote = true;
      await route.fulfill({ response, json: body });
    }
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();
  const message = page.locator('[data-message-id="msg_demo_07"]');
  await expect(
    message.getByRole("link", { name: "Download report" })
  ).toBeVisible();
  await message.getByRole("button", { name: "More actions" }).click();
  await expect(
    page.getByRole("menuitem", { name: /^Translate to/u })
  ).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Print", exact: true }).click();
  const printed = page.frameLocator('iframe[aria-hidden="true"]');
  await expect(
    printed.getByRole("link", { name: "Download report", includeHidden: true })
  ).toHaveAttribute("href", "https://example.org/report.pdf");
  await expect(printed.locator("strong")).toHaveText("report");
  await expect(printed.locator("blockquote")).toHaveText(
    "Original budget < €300"
  );
});

test("prints a plain-text forward whose only content is the quoted message", async ({
  page,
}) => {
  const quote = "-----Original Message-----\nInvoice 4815, total €320";
  await page.route(
    "**/api/mail/conversations/conv_demo_launch?*",
    async (route) => {
      const response = await route.fetch();
      const body = conversationBodySchema.parse(await response.json());

      const message = required(
        body.messages.find((entry) => entry.id === "msg_demo_07"),
        "seeded message"
      );

      Object.assign(message, {
        direction: "incoming",
        bodyHtml: null,
        bodyText: "",
        quotedText: quote,
      });
      await route.fulfill({ response, json: body });
    }
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();
  const message = page.locator('[data-message-id="msg_demo_07"]');
  await message.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Print", exact: true }).click();
  const printed = page.frameLocator('iframe[aria-hidden="true"]');
  await expect(printed.locator("pre")).toHaveText(quote);
});

test("does not restart a retry after discarding the message", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop composer lifecycle");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal/u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  let uploadIntents = 0;
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/api/mail/uploads"
    ) {
      uploadIntents += 1;
    }
  });
  let failNextUpload = true;
  await page.route(`**${LOCAL_S3_PATH}**`, async (route) => {
    if (failNextUpload) {
      failNextUpload = false;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: "Simulated upload failure" }),
      });

      return;
    }

    await route.continue();
  });

  const filename = "retry-close.txt";
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: filename,
    mimeType: "text/plain",
    buffer: Buffer.from("retry close"),
  });
  await expect(composer.getByText("Failed", { exact: true })).toBeVisible();
  expect(uploadIntents).toBe(1);

  let releaseDelete = () => {};

  const deleteGate = new Promise<void>((resolve) => {
    releaseDelete = resolve;
  });

  let markDeleteStarted = () => {};

  const deleteStarted = new Promise<void>((resolve) => {
    markDeleteStarted = resolve;
  });

  await page.route("**/api/mail/uploads/**", async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();

      return;
    }

    markDeleteStarted();
    await deleteGate;
    await route.continue().catch(() => {});
  });

  await composer.getByRole("button", { name: `Retry ${filename}` }).click();
  await deleteStarted;
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard draft" })
    .click();
  await expect(composer).toHaveCount(0);
  releaseDelete();

  // oxlint-disable-next-line landmines/no-fixed-sleep -- an upload that never starts has no event to wait for
  await page.waitForTimeout(300);
  expect(uploadIntents).toBe(1);
});

test("shows upload intent failures inside the attachment card", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await page.route("**/api/mail/uploads?**", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();

      return;
    }

    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({
        ok: false,
        error: { code: "BAD_REQUEST", message: "Simulated intent failure" },
      }),
    });
  });

  const filename = "intent-failure.txt";
  await composer.locator('input[type="file"]:not([accept])').setInputFiles({
    name: filename,
    mimeType: "text/plain",
    buffer: Buffer.from("intent failure"),
  });
  const card = composer.locator("[data-linked-attachment-node]");
  await expect(card).toContainText(filename);
  await expect(card).toContainText("Upload failed");
  await expect(composer.getByText("Failed", { exact: true })).toBeVisible();

  await composer.getByRole("button", { name: "Close composer" }).click();
});

for (const field of ["Cc", "Bcc"] as const) {
  test(`follows up on ${field}-only mail and keeps the recipient in ${field}`, async ({
    page,
  }) => {
    // `alchemy dev`'s Email Sending reads To even for a Cc- or Bcc-only
    // message (workers-sdk#16789), so the send fails here; Cloudflare's
    // takes it. The stack tests give it a To (test/stack/mailbox.ts).
    test.fail(true, "Local Email Sending needs a To (workers-sdk#16789)");
    await page.goto("/");
    await page.getByRole("button", { name: "Open seeded local demo" }).click();
    await expect(page).toHaveURL(/mbx_demo_personal$/u);

    const mailboxId = "mbx_demo_personal";
    const colleague = "colleague@example.test";

    const sent = await page.request.post("/api/mail/messages", {
      data: {
        mailboxId,
        requestId: crypto.randomUUID(),
        [field.toLowerCase()]: [colleague],
        subject: `${field} follow-up`,
        bodyText: "First note",
      },
    });

    expect(sent.status()).toBe(201);

    const { conversationId } = z
      .object({
        conversationId: z.string(),
        transportState: z.literal("submitted"),
      })
      .parse(await sent.json());

    await page.goto(`/mail/${mailboxId}/sent/${conversationId}`);
    await page.getByRole("button", { name: "Follow up", exact: true }).click();

    const form = page.locator("form").filter({
      has: page.getByRole("textbox", { name: "Reply", exact: true }),
    });

    await form
      .getByRole("textbox", { name: "Reply", exact: true })
      .fill("Second note");
    await form.getByRole("button", { name: `Remove ${colleague}` }).click();
    const send = form.getByRole("button", { name: "Send", exact: true });
    await expect(send).toBeDisabled();

    const recipients = form.getByRole("combobox", {
      name: `${field} recipients`,
    });

    await recipients.fill(colleague);
    await recipients.press("Enter");

    const response = page.waitForResponse(
      (r) =>
        r.request().method() === "POST" &&
        new URL(r.url()).pathname.endsWith("/replies")
    );

    await send.click();
    const reply = await response;
    expect(reply.status()).toBe(201);
    expect(await reply.json()).toMatchObject({ transportState: "submitted" });

    const conversation = await page.request.get(
      `/api/mail/conversations/${conversationId}?mailboxId=${mailboxId}`
    );

    expect((await conversation.json()).messages).toContainEqual(
      expect.objectContaining({
        bodyText: "Second note",
        toAddresses: [],
        ccAddresses: field === "Cc" ? [colleague] : [],
        bccAddresses: field === "Bcc" ? [colleague] : [],
      })
    );
  });
}

test("offers Reply and Reply all on a group message", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open Your Workers architecture review" })
    .click();

  const message = page.locator('[data-message-id="msg_demo_02"]');
  await expandMessage(message);
  await expect(
    message.getByRole("button", { name: "Reply to this message" })
  ).toBeVisible();
  await expect(page.locator("form")).toHaveCount(0);
  // Secondary reply modes live in the message's More menu.
  await message.getByRole("button", { name: "More actions" }).click();
  await page
    .getByRole("menuitem", { name: "Reply all to this message" })
    .click();
  await expect(
    page.locator("form").getByRole("button", { name: /Reply all/u })
  ).toBeVisible();
  await expect(page.getByText("2 people", { exact: true })).toBeVisible();
  await message.getByRole("button", { name: "Reply to this message" }).click();
  const replyForm = page.locator("form");
  await replyForm.getByRole("button", { name: "Cc", exact: true }).click();
  const replyCc = replyForm.getByRole("combobox", { name: "Cc recipients" });
  await replyCc.fill("maya");
  // The demo also has an outsider using Maya's name; pick her real address.
  await page
    .getByRole("option", { name: /Maya Chen maya@demo\.example/u })
    .click();
  await expect(replyForm.getByText("Maya Chen", { exact: true })).toBeVisible();
  await replyForm.getByRole("button", { name: /Remove maya@/u }).click();

  const replyUploadCreated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().includes("/api/mail/uploads?") &&
      response.status() === 201
  );

  const replyDropPrevented = await replyForm.evaluate((form) => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([new Uint8Array(4_000_000)], "reply-note.txt", {
        type: "text/plain",
      })
    );

    const dragOver = new DragEvent("dragover", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });

    const drop = new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
    });

    form.dispatchEvent(dragOver);
    form.dispatchEvent(drop);

    return dragOver.defaultPrevented && drop.defaultPrevented;
  });

  expect(replyDropPrevented).toBe(true);
  await replyUploadCreated;
  await expect(
    replyForm.getByText("30-day link", { exact: true })
  ).toBeVisible();
  // The link card is in the text now, so the reply box isn't empty.
  await replyForm
    .getByRole("textbox", { name: "Reply" })
    .pressSequentially("Following up privately.");
  await replyForm.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page).toHaveURL(/\/mail\/[^/]+\/sent\/conv_[^/]+$/u);
  await expect(
    page
      .getByLabel("Reading pane", { exact: true })
      .getByText("Following up privately.", { exact: false })
  ).toBeVisible();
  // As in a new message, the linked file is a download link in the text.
  await expect(
    page.getByRole("link", { name: "reply-note.txt Download file" })
  ).toBeVisible();
});

test("restores an archived conversation to the inbox", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "State transition is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open Friday launch checklist" })
    .click();
  await page.getByRole("button", { name: "Archive conversation" }).click();

  await folderButton(page, "Archive").click();
  await page.getByRole("button", { name: /Friday launch checklist/u }).click();
  await page.getByRole("button", { name: "Restore conversation" }).click();

  await folderButton(page, "Inbox").click();
  await expect(
    page.getByText("Friday launch checklist", { exact: true })
  ).toBeVisible();
});

test("filters unread mail and applies bulk actions to loaded conversations", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Bulk list actions are covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);

  const unreadButton = page.getByRole("button", {
    name: "Unread",
    exact: true,
  });

  const unreadRequest = page.waitForResponse((response) => {
    const url = new URL(response.url());

    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/mail/conversations" &&
      url.searchParams.get("unreadOnly") === "true"
    );
  });

  await unreadButton.click();
  await unreadRequest;
  await expect(unreadButton).toHaveAttribute("aria-pressed", "true");

  // The filter is a segmented All/Unread control.
  await page.getByRole("button", { name: "All", exact: true }).click();
  await expect(unreadButton).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.getByRole("button", { name: "Open The craft behind fast software" })
  ).toBeVisible();

  const loadedCount = await page
    .getByRole("button", { name: /^Open /u })
    .count();

  expect(loadedCount).toBeGreaterThan(1);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "Select loaded conversations" })
    .click();
  await expect(
    page.getByText(`${loadedCount} selected`, { exact: true })
  ).toBeVisible();
  await page
    .getByRole("checkbox", { name: "Deselect loaded conversations" })
    .click();
  await expect(page.getByText("0 selected", { exact: true })).toBeVisible();

  const subjects = [
    "The craft behind fast software",
    "Your Workers architecture review",
  ];

  await selectConversations(page, subjects);

  await expect(
    page.getByRole("button", { name: "Move selected", exact: true })
  ).toBeEnabled();
  await page.getByRole("button", { name: "Archive selected" }).click();
  await expect(
    page.getByText("2 conversations archived", { exact: true })
  ).toBeVisible();

  await Promise.all(
    subjects.map((subject) =>
      expect(page.getByRole("button", { name: `Open ${subject}` })).toHaveCount(
        0
      )
    )
  );

  await folderButton(page, "Archive").click();
  await page.getByRole("button", { name: "Select", exact: true }).click();

  await selectConversations(page, subjects);

  await page.getByRole("button", { name: "Restore selected" }).click();
  await expect(
    page.getByText("2 conversations restored", { exact: true })
  ).toBeVisible();

  await folderButton(page, "Inbox").click();

  await Promise.all(
    subjects.map((subject) =>
      expect(
        page.getByRole("button", { name: `Open ${subject}` })
      ).toBeVisible()
    )
  );
});

test("permanently deletes a selected conversation from Trash", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Destructive bulk action is covered once"
  );
  await page.goto("/");
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/auth/mock/login") && response.ok()
    ),
    page.getByRole("button", { name: "Open seeded local demo" }).click(),
  ]);

  const subject = `Permanent delete ${Date.now()}`;

  const created = z.object({ conversationId: z.string() }).parse(
    await page.evaluate(async (messageSubject) => {
      const response = await fetch("/api/mail/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId: "mbx_demo_personal",
          to: ["delete-test@example.com"],
          cc: [],
          bcc: [],
          subject: messageSubject,
          bodyText: "Temporary conversation used by the permanent-delete test.",
          attachments: [],
        }),
      });

      if (!response.ok) throw new Error(await response.text());

      return response.json();
    }, subject)
  );

  await page.goto("/mail/mbx_demo_personal/sent");
  await expect(
    page.getByRole("button", { name: `Open ${subject}` })
  ).toBeVisible();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: `Select ${subject}` }).click();
  await expect(
    page.getByRole("button", { name: "Move selected", exact: true })
  ).toBeDisabled();
  await page.getByRole("button", { name: "Move selected to Trash" }).click();
  await expect(
    page.getByText("1 conversation moved to Trash", { exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Open ${subject}` })
  ).toHaveCount(0);

  await folderButton(page, "Trash").click();
  await expect(
    page.getByRole("button", { name: `Open ${subject}` })
  ).toBeVisible();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: `Select ${subject}` }).click();
  const reader = await page.context().newPage();
  await reader.goto(`/mail/mbx_demo_personal/trash/${created.conversationId}`);
  await expect(
    reader.getByRole("heading", { name: subject, exact: true })
  ).toBeVisible();

  await page
    .getByRole("button", { name: "Delete selected permanently" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Delete permanently?" })
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Delete permanently", exact: true })
    .click();
  await expect(
    page.getByText("1 conversation deleted permanently", { exact: true })
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: `Open ${subject}` })
  ).toHaveCount(0);

  const deletedStatus = await page.evaluate(async (conversationId) => {
    const response = await fetch(
      `/api/mail/conversations/${encodeURIComponent(conversationId)}?mailboxId=mbx_demo_personal`
    );

    return response.status;
  }, created.conversationId);

  expect(deletedStatus).toBe(404);
  await expect(reader).toHaveURL(/\/mail\/mbx_demo_personal\/trash$/u);
  await expect(
    reader.getByRole("heading", { name: subject, exact: true })
  ).toHaveCount(0);
  await reader.close();
});

test("opens a forwarded message in the corner composer", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Composer path is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: "Open The craft behind fast software" })
    .click();

  const message = page.locator('[data-message-id="msg_demo_01"]');
  await expandMessage(message);
  await message.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Forward this message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer).toBeVisible();
  await expect(
    composer.getByText("Forwarding Kai Lindqvist", { exact: true })
  ).toBeVisible();
  await expect(composer.getByPlaceholder("Subject")).toHaveValue(
    "Fwd: The craft behind fast software"
  );
  const saved = draftSaved(page);
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Please review this.");
  await saved;

  const source = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
      "/api/mail/messages/msg_demo_01/forward-source"
  );

  await page.reload();
  expect((await source).status()).toBe(200);
  await expect(
    composer.getByText("Forwarding Kai Lindqvist", { exact: true })
  ).toBeVisible();
  await expect(
    composer.getByRole("textbox", { name: "Message body" })
  ).toContainText("Please review this.");
});

test("signs out without leaving stale mailbox state", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\//u);
  await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
  const accountButton = page.getByRole("button", { name: /^Account:/u });
  await accountButton.click();
  const signOut = page.getByRole("menuitem", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  await signOut.click();

  await expect(
    page.getByRole("heading", { name: "Sign in to your workspace" })
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Inbox" })).toHaveCount(0);
});

// The tests below change demo mail other tests read, so they run last.

test("closing the composer goes back to where it opened", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Composer history is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await folderButton(page, "Archive").click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);

  const composer = page.getByRole("dialog", { name: "New message" });
  const body = composer.getByRole("textbox", { name: "Message body" });

  const writeAndSave = async (text: string) => {
    await page.getByRole("button", { name: "New message" }).click();
    const saved = draftSaved(page);
    await body.click();
    await page.keyboard.type(text);
    await saved;
  };

  // Closed, its draft stays in Drafts; Back then leaves Archive, and
  // Forward opens the draft again.
  await writeAndSave("Kept for later");
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);
  await expect(composer).toHaveCount(0);
  await page.goForward();
  await expect(body).toContainText("Kept for later");
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);

  // Discarded, Forward doesn't bring it back.
  await writeAndSave("Thrown away");
  await composer.getByRole("button", { name: "Discard draft" }).click();
  await page
    .getByRole("alertdialog", { name: "Discard this draft?" })
    .getByRole("button", { name: "Discard draft" })
    .click();
  await expect(composer).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);
  await expect(composer).toHaveCount(0);

  // Sent, Back leaves the page it was written on and doesn't reopen it.
  await folderButton(page, "Inbox").click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.getByRole("button", { name: "New message" }).click();
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("grace@example.net");
  await to.press("Enter");
  await composer.getByPlaceholder("Subject").fill("Sent from history");
  await body.fill("Sent and gone");
  await composer.getByRole("button", { name: "Send", exact: true }).click();
  await expect(composer).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/archive$/u);
  await expect(composer).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goForward();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await expect(composer).toHaveCount(0);
});

test("discarding the open draft from Drafts closes it without saving", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The corner composer beside the list"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await folderButton(page, "Drafts").click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/drafts$/u);
  const composer = await compose(page);
  const saved = draftSaved(page);
  await composer.getByPlaceholder("Subject").fill("Discarded from the list");
  await saved;
  // An edit the next save would write.
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Not saved yet");

  let saves = 0;
  page.on("request", (request) => {
    if (
      request.method() === "PUT" &&
      new URL(request.url()).pathname.startsWith("/api/mail/drafts/")
    ) {
      saves += 1;
    }
  });

  await page.getByRole("button", { name: "Select", exact: true }).click();
  await selectConversations(page, ["Discarded from the list"]);
  await page.getByRole("button", { name: "Discard selected drafts" }).click();
  await expect(page.getByText("1 draft discarded")).toBeVisible();
  await expect(composer).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/drafts$/u);
  // oxlint-disable-next-line landmines/no-fixed-sleep -- a save that never comes has no event to wait for
  await page.waitForTimeout(500);
  expect(saves).toBe(0);
  await expect(page.getByText(/Could not save|another window/u)).toHaveCount(0);
});

test("Next takes the open conversation's place, and Back after closing reopens it", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The reader bar is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Your Workers architecture review/u })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);

  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(page).toHaveURL(/\/inbox\/conv_/u);
  await expect(page).not.toHaveURL(/conv_demo_edgeworks/u);
  const next = page.url();
  await page.getByRole("button", { name: "Close reading pane" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // Back reopens the conversation Next went to, then the list: not the
  // first conversation.
  await page.goBack();
  await expect(page).toHaveURL(next);
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
});

/** The reading pane's scrolling box around the open conversation. */
function readerScroll(page: Page) {
  return page
    .getByRole("article")
    .first()
    .evaluate((article) => {
      let box = article.parentElement;

      while (box && getComputedStyle(box).overflowY !== "auto") {
        box = box.parentElement;
      }

      return box?.scrollTop ?? -1;
    });
}

test("Next opens the next conversation at its top", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The reader bar is covered once"
  );

  // Every conversation long enough to scroll.
  await page.route("**/api/mail/conversations/*?*", async (route) => {
    const response = await route.fetch();
    const body = conversationBodySchema.parse(await response.json());

    for (const message of body.messages) {
      message.bodyHtml = undefined;
      message.bodyText = Array.from(
        { length: 200 },
        (_, index) => `Long conversation line ${index + 1}`
      ).join("\n");
    }

    await route.fulfill({ response, json: body });
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Your Workers architecture review/u })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);
  await expect(
    page.getByText("Long conversation line 200").first()
  ).toBeVisible();

  await page.getByRole("article").first().hover();
  await page.mouse.wheel(0, 2000);
  await expect.poll(() => readerScroll(page)).toBeGreaterThan(1000);

  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(page).not.toHaveURL(/conv_demo_edgeworks/u);
  await expect(
    page
      .getByRole("article")
      .getByRole("heading", { name: "Your Workers architecture review" })
  ).toHaveCount(0);
  await expect(
    page.getByText("Long conversation line 200").first()
  ).toBeVisible();
  expect(await readerScroll(page)).toBe(0);
});

test("a message taller than the pane is read once scrolled through", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Read state is covered once");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await mailNavigation(page)
    .getByRole("button", { name: /^Customer care/u })
    .click();

  // The first message fills the pane; the unread one below it, received
  // here, has an HTML body many panes tall, laid out in its frame only after
  // the conversation opens.
  await page.route(
    "**/api/mail/conversations/conv_demo_customer3?*",
    async (route) => {
      const response = await route.fetch();
      const body = conversationBodySchema.parse(await response.json());

      const first = required(
        body.messages.find((message) => message.id === "msg_demo_10"),
        "the conversation starts with msg_demo_10"
      );

      const tall = required(
        body.messages.find((message) => message.id === "msg_demo_11"),
        "the conversation goes on with msg_demo_11"
      );

      first.bodyText = Array.from(
        { length: 80 },
        (_, index) => `Visible message line ${index + 1}`
      ).join("\n");

      for (const [key, value] of Object.entries(first)) {
        if (key.startsWith("from")) tall[key] = value;
      }

      tall.direction = "incoming";
      tall.isRead = false;
      tall.bodyHtml = `<h2>Release notes</h2>${Array.from(
        { length: 400 },
        (_, index) => `<p>Tall message paragraph ${index + 1}</p>`
      ).join("")}`;

      await route.fulfill({ response, json: body });
    }
  );

  const readMessageIds = new Set<string>();
  page.on("request", (request) => {
    const messageId = new URL(request.url()).pathname.match(
      /\/api\/mail\/messages\/([^/]+)\/read$/u
    )?.[1];

    if (
      request.method() === "PATCH" &&
      messageId &&
      readChangeSchema.safeParse(request.postDataJSON()).data?.isRead === true
    ) {
      readMessageIds.add(messageId);
    }
  });

  await page
    .getByRole("button", { name: "Open Shared inbox notifications" })
    .click();
  await expect.poll(() => readMessageIds.has("msg_demo_10")).toBe(true);

  const tall = page.locator('[data-message-id="msg_demo_11"]');
  await expect(
    tall
      .frameLocator('iframe[title^="HTML body"]')
      .getByText("Tall message paragraph 400")
  ).toBeAttached();
  // oxlint-disable-next-line landmines/no-fixed-sleep -- a read that never comes has no event to wait for
  await page.waitForTimeout(1000);
  expect(readMessageIds.has("msg_demo_11")).toBe(false);

  // Scrolled through smoothly, a little at a time, as a reader does: the
  // message comes into view a few pixels at first.
  await page.getByRole("article").first().hover();

  for (let step = 0; step < 150 && !readMessageIds.has("msg_demo_11"); step++) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- scrolling is a series of steps, in order
    await page.mouse.wheel(0, 40);
    // Lets a frame render the scroll before the next step.
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(resolve);
        })
    );
  }

  await expect.poll(() => readMessageIds.has("msg_demo_11")).toBe(true);
});

test("the original message stays open as the composer's draft is first saved", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Desktop composer interactions"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Your Workers architecture review/u })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks$/u);

  // The first save waits until the original message is open.
  const sheet = page.getByRole("dialog", { name: "Original message" });
  const heldSaves: Route[] = [];

  await page.route("**/api/mail/drafts/**", (route) => {
    heldSaves.push(route);
  });

  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("textbox", { name: "Message body" }).click();
  await page.keyboard.type("Saved while the original is open");
  // Out of the way of the message's menu.
  await composer.getByRole("button", { name: "Minimize composer" }).click();

  const message = page.locator('[data-message-id="msg_demo_02"]');
  await message.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Show original" }).click();
  await expect(sheet).toBeVisible();
  await page.unroute("**/api/mail/drafts/**");
  await Promise.all(heldSaves.map((route) => route.continue()));

  await expect(page).toHaveURL(/\?compose=new-drf_/u);
  await expect(sheet).toBeVisible();

  // Back still closes it, to the conversation and its composer.
  await page.goBack();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_edgeworks\?compose=/u);
});

test("Back after emptying Trash doesn't open the deleted conversation", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "Destructive action is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  const subject = `Emptied ${Date.now()}`;

  const sent = await page.request.post("/api/mail/messages", {
    data: {
      requestId: crypto.randomUUID(),
      mailboxId: "mbx_demo_personal",
      to: ["empty-test@example.com"],
      cc: [],
      bcc: [],
      subject,
      bodyText: "Temporary conversation used by the Empty Trash test.",
      attachments: [],
    },
  });

  expect(sent.ok()).toBe(true);

  const { conversationId } = z
    .object({ conversationId: z.string() })
    .parse(await sent.json());

  const trashed = await page.request.patch(
    "/api/mail/conversations/bulk?mailboxId=mbx_demo_personal",
    {
      data: {
        type: "update",
        conversationIds: [conversationId],
        sourceFolderId: "sent",
        update: { mailboxState: "trash" },
      },
    }
  );

  expect(trashed.ok()).toBe(true);

  await folderButton(page, "Trash").click();
  await page.getByRole("button", { name: `Open ${subject}` }).click();
  await expect(page).toHaveURL(new RegExp(`/trash/${conversationId}$`, "u"));

  await page.getByRole("button", { name: "Empty Trash" }).click();
  await page
    .getByRole("alertdialog", { name: "Empty Trash?" })
    .getByRole("button", { name: "Empty Trash" })
    .click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/trash$/u);

  // The list took the deleted conversation's entry.
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\/trash$/u);
  await expect(page.getByText("Could not load this conversation")).toHaveCount(
    0
  );
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
});

test("moving split-off spam to the Inbox opens the thread it rejoined", async ({
  page,
}, testInfo) => {
  test.skip(
    testInfo.project.name !== "desktop",
    "The reader bar is covered once"
  );
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // The customer's message leaves its thread (with the reply to it) for Spam.
  const reported = await page.request.post(
    "/api/mail/messages/msg_demo_10/report?mailboxId=mbx_demo_support"
  );

  expect(reported.ok()).toBe(true);

  const [place] = z
    .object({ places: z.array(z.object({ conversationId: z.string() })) })
    .parse(await reported.json()).places;

  const splitOff = required(place, "the reported message's place");
  expect(splitOff.conversationId).not.toBe("conv_demo_customer3");

  await page.goto(`/mail/mbx_demo_support/spam/${splitOff.conversationId}`);
  await page.getByRole("button", { name: "Move to folder" }).click();
  await page.getByRole("menuitem", { name: "Inbox" }).click();

  await expect(page).toHaveURL(
    /\/mail\/mbx_demo_support\/inbox\/conv_demo_customer3$/u
  );
  await expect(page.locator('[data-message-id="msg_demo_10"]')).toBeVisible();
});

test("a message marked unread stays unread while it is on screen", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Read state is covered once");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  // Opened once, the message is read.
  const conversationUrl = "/mail/mbx_demo_personal/inbox/conv_demo_edgeworks";
  await page.goto(conversationUrl);
  await expect
    .poll(async () => {
      const response = await page.request.get(
        "/api/mail/conversations/conv_demo_edgeworks?mailboxId=mbx_demo_personal"
      );

      return z
        .object({ messages: z.array(z.object({ isRead: z.boolean() })) })
        .parse(await response.json())
        .messages.every((message) => message.isRead);
    })
    .toBe(true);

  // Opened again, it arrives read; marked unread, nothing reads it again.
  await page.reload();

  const readChanges: boolean[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === "/api/mail/messages/msg_demo_02/read"
    ) {
      readChanges.push(readChangeSchema.parse(request.postDataJSON()).isRead);
    }
  });

  const message = page.locator('[data-message-id="msg_demo_02"]');
  await message.getByRole("button", { name: "More actions" }).click();
  await page
    .getByRole("menuitem", { name: "Mark as unread from here" })
    .click();
  await expect.poll(() => readChanges).toEqual([false]);
  // oxlint-disable-next-line landmines/no-fixed-sleep -- a change that never comes has no event to wait for
  await page.waitForTimeout(1500);
  expect(readChanges).toEqual([false]);
});

/** The next save of a draft that succeeds. */
function draftSaved(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.startsWith("/api/mail/drafts/") &&
      response.ok()
  );
}

/** Opens a new message with `text` in it, saved once given. */
async function compose(page: Page, text?: string) {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(page).toHaveURL(/\?compose=new-drf_/u);

  if (text) {
    const saved = draftSaved(page);
    await composer.getByRole("textbox", { name: "Message body" }).click();
    await page.keyboard.type(text);
    await saved;
  }

  return composer;
}

const EDGEWORKS = /^Open Your Workers architecture review/u;

test("Back closes the composer, and Forward opens its draft again", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  const composer = await compose(page, "Closed by Back");

  await page.goBack();
  await expect(composer).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  await page.goForward();
  await expect(page).toHaveURL(/\?compose=new-drf_/u);
  await expect(
    composer.getByRole("textbox", { name: "Message body" })
  ).toContainText("Closed by Back");
});

test("the composer stays open through Next and a reload", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Composer history");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: EDGEWORKS }).click();
  await expect(page).toHaveURL(/\/conv_demo_edgeworks$/u);
  const composer = await compose(page, "Kept through Next");
  const body = composer.getByRole("textbox", { name: "Message body" });

  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(page).toHaveURL(/\/inbox\/conv_[^/?]+\?compose=new-drf_/u);
  await expect(page).not.toHaveURL(/conv_demo_edgeworks/u);
  await expect(body).toContainText("Kept through Next");

  await page.reload();
  await expect(body).toContainText("Kept through Next");

  // Next after the reload stays in the page: the composer is still there.
  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(page).toHaveURL(/\/inbox\/conv_[^/?]+\?compose=new-drf_/u);
  await expect(body).toContainText("Kept through Next");
});

test("a link with ?compose= opens its draft over the conversation", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Composer history");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const composer = await compose(page, "Opened from a link");

  const draftId = required(
    /[?&]compose=new-(drf_[^&]+)/u.exec(page.url())?.[1],
    "the draft's id in the URL"
  );

  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);

  const draftReads: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());

    if (request.method() === "GET" && pathname.startsWith("/api/mail/drafts")) {
      draftReads.push(pathname);
    }
  });
  await page.goto(
    `/mail/mbx_demo_personal/inbox/conv_demo_edgeworks?compose=${draftId}`
  );
  await expect(
    composer.getByRole("textbox", { name: "Message body" })
  ).toContainText("Opened from a link");
  await expect(
    page.getByRole("heading", { name: /^Your Workers architecture review/u })
  ).toBeVisible();
  expect(draftReads).toEqual([`/api/mail/drafts/${draftId}`]);
});

test("a notification clicked while composing keeps the composer", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Composer history");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  const composer = await compose(page, "Interrupted by a notification");
  const body = composer.getByRole("textbox", { name: "Message body" });

  // What sw.js posts to the open app for a clicked notification.
  await page.evaluate(() => {
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent("message", {
        data: {
          type: "open",
          url: `${window.location.origin}/mail/mbx_demo_personal/inbox/conv_demo_edgeworks`,
        },
      })
    );
  });

  await expect(page).toHaveURL(/\/conv_demo_edgeworks\?compose=new-drf_/u);
  await expect(body).toContainText("Interrupted by a notification");

  // Closing it goes to its list, the composer still open.
  await page.getByRole("button", { name: "Close reading pane" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal\?compose=new-drf_/u);
  await expect(body).toContainText("Interrupted by a notification");
});

const conversationListSchema = z.looseObject({
  conversations: z.array(z.looseObject({ conversationId: z.string() })),
});

test("Next on a phone goes past the loaded page of the list", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "mobile", "The list hides on phones");

  // The shared inbox (three conversations) comes two a page.
  const ids: string[] = [];

  await page.route(
    (url) => url.pathname === "/api/mail/conversations",
    async (route) => {
      const url = new URL(route.request().url());

      if (
        url.searchParams.get("mailboxId") !== "mbx_demo_support" ||
        url.searchParams.get("folder") !== "inbox"
      ) {
        await route.continue();

        return;
      }

      const nextPage = url.searchParams.get("cursor") === "e2e-page-2";
      url.searchParams.delete("cursor");
      const response = await route.fetch({ url: url.toString() });
      const body = conversationListSchema.parse(await response.json());
      ids.splice(
        0,
        ids.length,
        ...body.conversations.map((item) => item.conversationId)
      );

      await route.fulfill({
        response,
        json: nextPage
          ? {
              ...body,
              conversations: body.conversations.slice(2),
              nextCursor: null,
            }
          : {
              ...body,
              conversations: body.conversations.slice(0, 2),
              nextCursor: "e2e-page-2",
            },
      });
    }
  );

  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page
    .getByRole("navigation", { name: "Mailbox and folders" })
    .getByRole("button", { name: /^Mailbox:/u })
    .click();
  await page
    .getByRole("dialog", { name: "Mailboxes" })
    .getByRole("button", { name: /^Customer care/u })
    .click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_support$/u);

  const rows = page
    .getByRole("region", { name: "Conversation list" })
    .getByRole("button", { name: /^Open /u });

  await expect(rows).toHaveCount(2);

  await rows.nth(1).click();
  const [, second, third] = ids;
  await expect(page).toHaveURL(
    new RegExp(`/inbox/${required(second, "a second conversation")}$`, "u")
  );

  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(page).toHaveURL(
    new RegExp(`/inbox/${required(third, "a third conversation")}$`, "u")
  );
});

test("a reply sent on a phone keeps the conversation where it was", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Phones scroll the conversation on its own");
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page
    .getByRole("button", { name: /^Open Intro: design systems meetup/u })
    .click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_meetup$/u);
  await page
    .getByRole("button", { name: /^Reply/u })
    .last()
    .click();

  const reply = page.getByRole("textbox", { name: "Reply" });

  await reply.fill("Thanks for letting me know.");

  // Scrolled down to the reply, then sampled on every frame until the sent
  // reply is in the thread.
  const reader = page.locator(
    'section[aria-label="Reading pane"] .overflow-y-auto:has(> article)'
  );

  const scrolled = await reader.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    element.dataset.lowestScroll = String(element.scrollTop);

    const sample = () => {
      element.dataset.lowestScroll = String(
        Math.min(Number(element.dataset.lowestScroll), element.scrollTop)
      );
      requestAnimationFrame(sample);
    };

    requestAnimationFrame(sample);

    return element.scrollTop;
  });

  expect(scrolled).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(
    page.getByRole("article").getByText("Thanks for letting me know.")
  ).toBeVisible();
  await expect(reply).toHaveCount(0);
  // The reply joined this conversation, which stayed open.
  await expect(page).toHaveURL(/\/inbox\/conv_demo_meetup$/u);

  // It never went back to the top on the way.
  expect(
    Number(await reader.getAttribute("data-lowest-scroll"))
  ).toBeGreaterThan(scrolled / 2);
});
