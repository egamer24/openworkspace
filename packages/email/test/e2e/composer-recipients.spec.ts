import { expect, test } from "playwright/test";

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
});

test("pasting recipients keeps addresses on both sides of the selection", async ({
  page,
}) => {
  await page.getByRole("button", { name: "New message" }).click();
  const to = page.getByRole("combobox", { name: "To recipients" });
  await to.fill("anna@example.net, replace, carol@example.net");
  await to.evaluate((input: HTMLInputElement) => {
    const start = input.value.indexOf("replace");
    input.setSelectionRange(start, start + "replace".length);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "bob@example.net; dan@example.net");
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData,
      })
    );
  });
  await expect(to).toHaveValue("");
  await Promise.all(
    ["anna", "bob", "dan", "carol"].map((name) =>
      expect(
        page.getByRole("button", { name: `Remove ${name}@example.net` })
      ).toBeVisible()
    )
  );
});

test("Enter keeps a complete address unless a suggested contact was selected", async ({
  page,
}) => {
  await page.getByRole("button", { name: "New message" }).click();
  const to = page.getByRole("combobox", { name: "To recipients" });
  const literal = "lena@harborlight.example";
  const contact = "elena@harborlight.example";
  const suggestion = page.getByRole("option").filter({ hasText: contact });

  const literalChip = page.getByRole("button", {
    name: `Remove ${literal}`,
    exact: true,
  });

  const contactChip = page.getByRole("button", {
    name: `Remove ${contact}`,
    exact: true,
  });

  await to.fill(literal);
  await expect(to).toHaveAttribute("aria-expanded", "true");
  await expect(suggestion).toBeVisible();
  await to.press("Enter");
  await expect(literalChip).toBeVisible();
  await expect(contactChip).toHaveCount(0);

  await literalChip.click();
  await to.fill(literal);
  await expect(to).toHaveAttribute("aria-expanded", "true");
  await expect(suggestion).toBeVisible();
  await to.press("ArrowDown");
  await to.press("Enter");
  await expect(contactChip).toBeVisible();

  await to.fill("kai");
  await expect(
    page.getByRole("option", { name: /Kai Lindqvist/u })
  ).toBeVisible();
  await to.press("Enter");
  await expect(
    page.getByRole("button", { name: "Remove kai@lumen.example" })
  ).toBeVisible();
});

test("a group message keeps the editor and Send reachable and explains recipient errors", async ({
  page,
}) => {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const send = composer.getByRole("button", { name: "Send", exact: true });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await expect(composer.getByText(/at least one recipient/u)).toHaveCount(0);
  await composer.getByRole("button", { name: "Reply-to" }).click();

  const addresses = Array.from(
    { length: 51 },
    (_, i) => `accounting-${i}@example.net`
  );

  await to.fill(addresses.join(", "));
  await to.press("Enter");
  await expect(send).toBeDisabled();
  await expect(composer.getByText(/Use at most 50 recipients/u)).toBeVisible();
  await composer
    .getByRole("button", { name: `Remove ${addresses[0]}`, exact: true })
    .click();

  const replyTo = composer.getByRole("textbox", { name: "Reply-to" });
  await replyTo.fill("ops@");
  const body = composer.getByRole("textbox", { name: "Message body" });
  await body.click();
  await body.fill("For the team");
  await expect(replyTo).toHaveAttribute("aria-invalid", "true");
  await expect(composer.getByText("Check the Reply-to address")).toBeVisible();
  await expect(send).toBeDisabled();

  await replyTo.fill("ops@example.net");
  await body.click();
  await expect(composer.getByText("Check the Reply-to address")).toHaveCount(0);
  await expect(send).toBeInViewport({ ratio: 1 });
  await send.click({ trial: true });
});

test("an unfinished Cc survives closing a draft and must be completed before sending", async ({
  page,
}) => {
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  await composer.getByRole("button", { name: "Cc", exact: true }).click();
  const cc = composer.getByRole("combobox", { name: "Cc recipients" });
  await cc.fill("finance@");

  const id = new URL(page.url()).searchParams
    .get("compose")
    ?.replace(/^new-/u, "");

  expect(id).toBeTruthy();
  await composer.getByRole("button", { name: "Close composer" }).click();
  await expect(composer).toHaveCount(0);
  await page.goto(`/mail/mbx_demo_personal?compose=${id}`);
  await expect(cc).toHaveValue("finance@");
  await expect(cc).toHaveAttribute("aria-invalid", "true");
  await composer
    .getByRole("combobox", { name: "To recipients" })
    .fill("someone@example.net");
  await composer.getByRole("textbox", { name: "Subject" }).fill("Budget");
  await composer
    .getByRole("textbox", { name: "Message body" })
    .fill("Budget review");
  const send = composer.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await cc.fill("finance@example.net");
  await expect(send).toBeEnabled();

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/mail/messages"
  );

  await send.click();
  const response = await sent;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({
    to: ["someone@example.net"],
    cc: ["finance@example.net"],
  });
});

test("a reply restores its unfinished Bcc when returning to the conversation", async ({
  page,
}) => {
  await page
    .getByRole("button", { name: /^Open Intro: design systems meetup/u })
    .click();
  await page
    .getByRole("button", { name: /^Reply/u })
    .last()
    .click();
  await page.getByRole("button", { name: "Bcc", exact: true }).click();
  const bcc = page.getByRole("combobox", { name: "Bcc recipients" });
  await bcc.fill("team@");
  await page.goBack();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
  await page.goForward();
  await expect(bcc).toHaveValue("team@");
  await expect(page.getByText("Check the recipient addresses")).toBeVisible();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await bcc.fill("");
  await expect(send).toBeEnabled();
  await page.getByRole("button", { name: "Discard reply" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
  await expect(bcc).toHaveCount(0);
});

test("changing reply mode keeps an added Cc in the saved reply", async ({
  page,
}) => {
  await page
    .getByRole("button", { name: /^Open Your Workers architecture review/u })
    .click();
  await page.getByRole("button", { name: "Reply", exact: true }).click();

  const form = page
    .locator("form")
    .filter({ has: page.getByRole("textbox", { name: "Reply", exact: true }) });

  await form.getByRole("button", { name: "Cc", exact: true }).click();
  const cc = form.getByRole("combobox", { name: "Cc recipients" });
  await cc.fill("legal@example.net");
  await cc.press("Enter");
  await form.getByRole("button", { name: "Reply", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Reply all/u }).click();
  const maya = form.getByRole("button", { name: "Remove maya@demo.example" });
  const legal = form.getByRole("button", { name: "Remove legal@example.net" });
  await expect(maya).toBeVisible();
  await expect(legal).toBeVisible();
  await page.goBack();
  await expect(form).toHaveCount(0);
  await page.goForward();
  await expect(legal).toBeVisible();
  await expect(maya).toBeVisible();
  await form.getByRole("button", { name: "Reply all", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Reply jessica@/u }).click();
  await expect(maya).toHaveCount(0);
  await expect(legal).toBeVisible();
  await form.getByRole("button", { name: "Discard reply" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Discard reply" })
    .click();
  await expect(form).toHaveCount(0);
});
