import { required } from "@open-workspace/core/shared";
import { expect, test } from "playwright/test";
import type { Page, Request } from "playwright/test";
import { z } from "zod";

/**
 * Mail actions show at once, before the server answers: each test holds the
 * request with `page.route` and looks while it is held.
 */

test.skip(
  ({ isMobile }) => isMobile,
  "The list beside the reader is a desktop layout"
);

const OFFSITE = "Venue shortlist for the offsite";
const bulkPath = "/api/mail/conversations/bulk";

/** A request held until `release`. */
function hold(page: Page, matches: (request: Request) => boolean) {
  let release = () => {};

  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  const held = page.route(
    (url) => url.pathname.startsWith("/api/mail/"),
    async (route) => {
      if (!matches(route.request())) return route.fallback();
      await released;
      await route.continue();
    }
  );

  return { held, release: () => release() };
}

const bulkUpdate = z.object({
  type: z.literal("update"),
  update: z.object({ mailboxState: z.string().optional() }),
});

/** A bulk move into `state`. */
function movesTo(request: Request, state: string) {
  if (
    request.method() !== "PATCH" ||
    new URL(request.url()).pathname !== bulkPath
  ) {
    return false;
  }

  const body = bulkUpdate.safeParse(request.postDataJSON());

  return body.success && body.data.update.mailboxState === state;
}

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
}

function row(page: Page, subject: string) {
  return page
    .getByRole("region", { name: "Conversation list" })
    .getByRole("button", { name: new RegExp(`^Open ${subject}`, "u") });
}

function folderButton(page: Page, name: string) {
  return page
    .getByRole("navigation", { name: "Mailboxes and folders" })
    .getByRole("button", { name: new RegExp(`^${name}`, "u") });
}

test("steps between unread conversations after the open one is read", async ({
  page,
}) => {
  await signIn(page);

  const unread = page.waitForResponse(
    (response) => response.url().includes("unreadOnly=true") && response.ok()
  );

  await page.getByRole("button", { name: "Unread", exact: true }).click();
  await unread;

  const rows = page
    .getByRole("list", { name: "Inbox conversations" })
    .getByRole("button", { name: /^Open /u });

  const names = await rows.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("aria-label"))
  );

  const current = required(names[1], "there is a second unread conversation");
  const next = required(names[2], "there is another conversation after it");
  await page.getByRole("button", { name: current, exact: true }).click();
  await expect(
    page.getByRole("button", { name: current, exact: true })
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Previous conversation" })
  ).toBeEnabled();
  const heading = next.slice("Open ".length, next.lastIndexOf(" from "));
  await page.getByRole("button", { name: "Next conversation" }).click();
  await expect(
    page.getByRole("heading", { name: heading, exact: true })
  ).toBeVisible();
});

test("Undo on a spam report restores the selected conversation", async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page
    .getByRole("button", { name: `Select ${OFFSITE}`, exact: true })
    .click();
  await page.getByRole("button", { name: "Report spam", exact: true }).click();
  await expect(row(page, OFFSITE)).toHaveCount(0);

  const restored = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/conversations/undo-spam")
  );

  await page.getByRole("button", { name: "Undo", exact: true }).click();
  expect((await restored).ok()).toBe(true);
  await expect(row(page, OFFSITE)).toBeVisible();
});

test("archive leaves the list at once with Undo, which brings it back", async ({
  page,
}) => {
  await signIn(page);
  await row(page, OFFSITE).click();

  const archive = hold(page, (request) => movesTo(request, "archive"));
  await archive.held;
  await page.getByRole("button", { name: "Archive conversation" }).click();

  // Before the server answers: the row is gone, the reader closed, and
  // the toast offers Undo.
  await expect(row(page, OFFSITE)).toHaveCount(0);
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await expect(page.getByText("Conversation archived")).toBeVisible();

  const undo = hold(page, (request) => movesTo(request, "active"));
  await undo.held;
  archive.release();
  await page.getByRole("button", { name: "Undo" }).click();

  // Undo shows at once too, before its own answer.
  await expect(row(page, OFFSITE)).toBeVisible();

  const restored = page.waitForResponse(
    (response) => movesTo(response.request(), "active") && response.ok()
  );

  undo.release();
  await restored;
  await expect(row(page, OFFSITE)).toBeVisible();
});

test("a failed archive puts the row back and says why", async ({ page }) => {
  await signIn(page);
  await row(page, OFFSITE).click();

  // The archive fails, once it has been looked at.
  let release = () => {};

  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.route(
    (url) => url.pathname === bulkPath,
    async (route) => {
      await released;
      await route.fulfill({
        status: 500,
        json: {
          ok: false,
          error: { code: "INTERNAL", message: "Archiving failed in a test" },
        },
      });
    }
  );

  await page.getByRole("button", { name: "Archive conversation" }).click();
  await expect(row(page, OFFSITE)).toHaveCount(0);
  release();

  await expect(page.getByText("Archiving failed in a test")).toBeVisible();
  await expect(row(page, OFFSITE)).toBeVisible();
  // The reader opens it again: it never left.
  await expect(page).toHaveURL(/\/inbox\/conv_demo_offsite$/u);
});

test("Trash right after a delete shows the conversation, not an empty folder", async ({
  page,
}) => {
  await signIn(page);

  const subject = `Deleted at once ${Date.now()}`;

  const sent = await page.request.post("/api/mail/messages", {
    data: {
      requestId: crypto.randomUUID(),
      mailboxId: "mbx_demo_personal",
      to: ["optimistic-test@example.com"],
      cc: [],
      bcc: [],
      subject,
      bodyText: "Temporary conversation used by the optimistic delete test.",
      attachments: [],
    },
  });

  expect(sent.ok()).toBe(true);

  // Trash seen once, as it was then: its list stays cached.
  await folderButton(page, "Trash").click();
  await expect(page).toHaveURL(/\/trash$/u);
  await folderButton(page, "Sent").click();
  await row(page, subject).click();

  // Neither the delete nor Trash's next read come back while it looks.
  const trash = hold(
    page,
    (request) =>
      movesTo(request, "trash") ||
      (request.method() === "GET" &&
        new URL(request.url()).searchParams.get("folder") === "trash")
  );

  await trash.held;
  await page
    .getByRole("button", { name: "Move conversation to trash" })
    .click();
  await expect(row(page, subject)).toHaveCount(0);

  await folderButton(page, "Trash").click();
  await expect(row(page, subject)).toBeVisible();
  await expect(page.getByText("Trash is empty")).toHaveCount(0);
  trash.release();
  await expect(row(page, subject)).toBeVisible();
});

test("opening an unread conversation reads it before the server answers", async ({
  page,
}) => {
  await signIn(page);

  const unread = await page.request.patch(
    `${bulkPath}?mailboxId=mbx_demo_personal`,
    {
      data: {
        type: "read",
        isRead: false,
        conversationIds: ["conv_demo_meetup"],
      },
    }
  );

  expect(unread.ok()).toBe(true);
  await page.reload();

  const subject = "Intro: design systems meetup in November";

  const unreadDot = row(page, subject)
    .locator("xpath=..")
    .getByRole("img", { name: /unread messages$/u });

  await page.getByRole("button", { name: "Unread", exact: true }).click();
  await expect(unreadDot).toBeVisible();

  const read = hold(
    page,
    (request) =>
      request.method() === "PATCH" &&
      /\/api\/mail\/messages\/[^/]+\/read$/u.test(
        new URL(request.url()).pathname
      )
  );

  await read.held;

  const reported = page.waitForRequest(
    (request) =>
      request.method() === "PATCH" &&
      new URL(request.url()).pathname.endsWith("/read")
  );

  await row(page, subject).click();
  await reported;

  // Read while the report is still held: the row, and the bar's toggle.
  await expect(row(page, subject)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Mark conversation as unread" })
  ).toBeVisible();
  read.release();
});

test("by keyboard, focus goes back to the list after closing and after archiving", async ({
  page,
}) => {
  await signIn(page);

  // Opened from its row with Enter, closed with the reader's button: the
  // row it was opened from has focus again.
  await row(page, OFFSITE).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/inbox\/conv_demo_offsite$/u);
  await page.getByRole("button", { name: "Close reading pane" }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await expect(row(page, OFFSITE)).toBeFocused();

  // Archived, it leaves the list: the row after it takes focus.
  const next = await page
    .locator(`li:has(> button[aria-label^="Open ${OFFSITE}"]) + li > button`)
    .getAttribute("aria-label");

  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Archive conversation" }).focus();
  await page.keyboard.press("Enter");
  await expect(row(page, OFFSITE)).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: required(next, "a row after it") })
  ).toBeFocused();

  // Back where it was, for the tests after this one.
  const restored = page.waitForResponse(
    (response) => movesTo(response.request(), "active") && response.ok()
  );

  await page.getByRole("button", { name: "Undo" }).click();
  await restored;
});

test("selecting loaded search results acts only on the matching conversations", async ({
  page,
}) => {
  await signIn(page);
  await expect(row(page, OFFSITE)).toBeVisible();

  const matches = (request: Request) =>
    new URL(request.url()).searchParams.get("search") === "three decisions";

  const search = hold(page, matches);
  await search.held;
  const select = page.getByRole("button", { name: "Select", exact: true });
  const started = page.waitForRequest(matches);
  await page
    .getByPlaceholder("Search in Inbox", { exact: true })
    .filter({ visible: true })
    .fill("three decisions");

  try {
    await expect(select).toBeDisabled();
    await started;
    await expect(select).toBeDisabled();
  } finally {
    search.release();
  }

  await expect(select).toBeEnabled();
  await select.click();
  await page
    .getByRole("checkbox", { name: "Select loaded conversations", exact: true })
    .click();

  const changed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === bulkPath &&
      response.request().method() === "PATCH"
  );

  await page
    .getByRole("button", { name: /^Mark selected as (un)?read$/u })
    .click();
  const answer = await changed;
  expect(answer.ok()).toBe(true);
  expect(answer.request().postDataJSON()).toMatchObject({
    type: "read",
    conversationIds: ["conv_demo_launch"],
  });
});

test("Undo from Inbox and Archive restores the original custom folder", async ({
  page,
}) => {
  await signIn(page);
  const mailbox = "mbx_demo_personal";
  const id = "conv_demo_offsite";
  const folders = `/api/mail/mailboxes/${mailbox}/folders`;

  const create = async (name: string) => {
    const response = await page.request.post(folders, { data: { name } });
    expect(response.ok()).toBe(true);

    return z
      .object({ folder: z.object({ id: z.string() }) })
      .parse(await response.json()).folder.id;
  };

  const old = await create("Old orders");
  const destination = "New orders";
  const created = [old, await create(destination)];

  // The demo mailbox is shared by the run: its folders go with the test.
  try {
    const move = async (
      sourceFolderId: string,
      update: { mailboxState: string; folderId?: string | null }
    ) => {
      const response = await page.request.patch(
        `${bulkPath}?mailboxId=${mailbox}`,
        {
          data: {
            type: "update",
            sourceFolderId,
            conversationIds: [id],
            update,
          },
        }
      );

      expect(await response.json()).toMatchObject({ updatedCount: 1 });
    };

    const moveAndUndo = async (target: string) => {
      await page.getByRole("menuitem", { name: target, exact: true }).click();

      const restored = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === bulkPath &&
          response.request().postDataJSON()?.undo === true
      );

      await page.getByRole("button", { name: "Undo", exact: true }).click();
      expect(await (await restored).json()).toMatchObject({ updatedCount: 1 });

      const response = await page.request.get(
        `/api/mail/conversations/${id}?mailboxId=${mailbox}`
      );

      return response.json();
    };

    await move("inbox", { mailboxState: "active", folderId: old });
    await page.reload();
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page
      .getByRole("button", { name: `Select ${OFFSITE}`, exact: true })
      .click();
    await page
      .getByRole("button", { name: "Move selected", exact: true })
      .click();
    await expect(
      page.getByRole("menuitem", { name: "Old orders", exact: true })
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", {
        name: "Select The craft behind fast software",
        exact: true,
      })
      .click();
    await page
      .getByRole("button", { name: "Move selected", exact: true })
      .click();

    const filed = page.waitForRequest((request) => movesTo(request, "active"));
    expect(await moveAndUndo("Inbox")).toMatchObject({
      mailboxState: "active",
      folderId: old,
    });

    // The other selected thread was already in Inbox.
    expect((await filed).postDataJSON()).toMatchObject({
      conversationIds: [id],
    });

    await move(old, { mailboxState: "archive" });
    await page.goto(`/mail/${mailbox}/archive/${id}`);
    await page.getByRole("button", { name: "Move to folder" }).click();
    expect(await moveAndUndo(destination)).toMatchObject({
      mailboxState: "archive",
      folderId: old,
    });
    await move("archive", { mailboxState: "active", folderId: null });
  } finally {
    await Promise.all(
      created.map((folderId) => page.request.delete(`${folders}/${folderId}`))
    );
  }
});

test("Sent offers Restore for archived mail and restores only that part of a selection", async ({
  page,
}) => {
  await signIn(page);
  const mailbox = "mbx_demo_personal";
  const subject = "The craft behind fast software";
  const other = `Active sent thread ${crypto.randomUUID()}`;

  const sent = await page.request.post("/api/mail/messages", {
    data: {
      requestId: crypto.randomUUID(),
      mailboxId: mailbox,
      to: ["recipient@example.test"],
      cc: [],
      bcc: [],
      subject: other,
      bodyText: "Still active",
      attachments: [],
    },
  });

  expect(sent.ok()).toBe(true);
  await page.goto(`/mail/${mailbox}/sent`);

  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });

  await button("Select").click();
  await button(`Select ${subject}`).click();
  const archived = page.waitForResponse((r) => movesTo(r.request(), "archive"));
  await button("Archive selected").click();
  expect((await archived).ok()).toBe(true);

  await button("Select").click();
  await button(`Select ${subject}`).click();
  await expect(button("Restore selected")).toBeEnabled();
  await expect(button("Archive selected")).toHaveCount(0);
  await button(`Select ${other}`).click();
  await expect(button("Archive selected")).toBeEnabled();
  const restored = page.waitForResponse((r) => movesTo(r.request(), "active"));
  await button("Restore selected").click();
  const result = await restored;
  expect(result.request().postDataJSON().conversationIds).toEqual([
    "conv_demo_launch",
  ]);
  expect(await result.json()).toMatchObject({
    updatedCount: 1,
    places: [{ left: true }],
  });
});

test("a failed Inbox refresh keeps its rows and retries in place", async ({
  page,
}) => {
  await signIn(page);
  const message = row(page, "The craft behind fast software");
  await expect(message).toBeVisible();
  const endpoint = (url: URL) => url.pathname === "/api/mail/conversations";
  await page.route(endpoint, (route) =>
    route.fulfill({
      status: 503,
      json: { error: "Service temporarily unavailable" },
    })
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  const retry = page.getByRole("button", { name: "Retry refresh" });
  await expect(retry).toBeVisible();
  await expect(message).toBeVisible();
  await page.unroute(endpoint);
  await retry.click();
  await expect(retry).toHaveCount(0);
  await expect(message).toBeVisible();

  await page.route(endpoint, (route) =>
    route.fulfill({ status: 403, json: { error: "Mailbox access denied" } })
  );
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(
    page.getByText("Could not load conversations", { exact: true })
  ).toBeVisible();
  await expect(message).toHaveCount(0);
});

const LAUNCH = "The craft behind fast software";

/** A bulk move into `state` that fails once `release` is called. */
function holdFailing(page: Page, state: string) {
  let release = () => {};

  const released = new Promise<void>((resolve) => {
    release = resolve;
  });

  const held = page.route(
    (url) => url.pathname === bulkPath,
    async (route) => {
      if (!movesTo(route.request(), state)) return route.fallback();
      await released;
      await route.fulfill({
        status: 500,
        json: {
          ok: false,
          error: { code: "INTERNAL", message: `Moving to ${state} failed` },
        },
      });
    }
  );

  return { held, release: () => release() };
}

/** Opens `subject` from the Inbox and acts on it with `action`. */
async function actOn(page: Page, subject: string, action: string) {
  await row(page, subject).click();
  await expect(page).toHaveURL(/\/inbox\/conv_demo_/u);
  await page.getByRole("button", { name: action }).click();
  await expect(row(page, subject)).toHaveCount(0);
}

/** Puts a demo conversation back in the Inbox for the tests after this one. */
async function backToInbox(page: Page, id: string, from: string) {
  const response = await page.request.patch(
    `${bulkPath}?mailboxId=mbx_demo_personal`,
    {
      data: {
        type: "update",
        sourceFolderId: from,
        conversationIds: [id],
        update: { mailboxState: "active", folderId: null },
      },
    }
  );

  expect(response.ok()).toBe(true);
}

function inboxRead(request: Request) {
  const url = new URL(request.url());

  return (
    request.method() === "GET" &&
    url.pathname === "/api/mail/conversations" &&
    url.searchParams.get("folder") === "inbox"
  );
}

test("Undo of the first of two quick moves brings back only that one", async ({
  page,
}) => {
  await signIn(page);

  try {
    const archive = hold(page, (request) => movesTo(request, "archive"));
    const trash = hold(page, (request) => movesTo(request, "trash"));
    await Promise.all([archive.held, trash.held]);

    await actOn(page, OFFSITE, "Archive conversation");
    await actOn(page, LAUNCH, "Move conversation to trash");

    const archived = page
      .locator("[data-sonner-toast]")
      .filter({ hasText: "Conversation archived" });

    // Hovering a toast spreads the stack out.
    await page.locator("[data-sonner-toast]").first().hover();
    await archived.getByRole("button", { name: "Undo" }).click();

    const restored = page.waitForResponse(
      (response) => movesTo(response.request(), "active") && response.ok()
    );

    // Undo waits for the archive's answer; the trash is still in flight.
    archive.release();
    await restored;
    await expect(row(page, OFFSITE)).toBeVisible();
    await expect(row(page, LAUNCH)).toHaveCount(0);

    const trashed = page.waitForResponse(
      (response) => movesTo(response.request(), "trash") && response.ok()
    );

    trash.release();
    await trashed;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(row(page, OFFSITE)).toBeVisible();
    await expect(row(page, LAUNCH)).toHaveCount(0);
  } finally {
    await backToInbox(page, "conv_demo_launch", "trash");
  }
});

test("a move that fails while a later one is in flight keeps the later one", async ({
  page,
}) => {
  await signIn(page);

  try {
    const archive = holdFailing(page, "archive");
    const trash = hold(page, (request) => movesTo(request, "trash"));
    await Promise.all([archive.held, trash.held]);

    await actOn(page, OFFSITE, "Archive conversation");
    await actOn(page, LAUNCH, "Move conversation to trash");

    archive.release();
    await expect(page.getByText("Moving to archive failed")).toBeVisible();
    await expect(row(page, LAUNCH)).toHaveCount(0);

    trash.release();
    await expect(row(page, OFFSITE)).toBeVisible();
    await expect(row(page, LAUNCH)).toHaveCount(0);
  } finally {
    await backToInbox(page, "conv_demo_launch", "trash");
  }
});

test("a move that fails after a later one succeeded does not bring that one back", async ({
  page,
}) => {
  await signIn(page);

  try {
    const archive = holdFailing(page, "archive");
    const trash = hold(page, (request) => movesTo(request, "trash"));
    await Promise.all([archive.held, trash.held]);

    await actOn(page, OFFSITE, "Archive conversation");
    await actOn(page, LAUNCH, "Move conversation to trash");

    const trashed = page.waitForResponse(
      (response) => movesTo(response.request(), "trash") && response.ok()
    );

    trash.release();
    await trashed;

    // The Inbox read after the failure is held: what shows meanwhile is the
    // cache's own doing.
    const refresh = hold(page, inboxRead);
    await refresh.held;
    const reading = page.waitForRequest(inboxRead);
    archive.release();
    await expect(page.getByText("Moving to archive failed")).toBeVisible();
    await reading;
    await expect(row(page, LAUNCH)).toHaveCount(0);

    refresh.release();
    await expect(row(page, OFFSITE)).toBeVisible();
    await expect(row(page, LAUNCH)).toHaveCount(0);
  } finally {
    await backToInbox(page, "conv_demo_launch", "trash");
  }
});
