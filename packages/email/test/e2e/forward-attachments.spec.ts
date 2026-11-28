import { expect, test } from "playwright/test";

test("reopens and sends a forward with only its selected files", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  const send = composer.getByRole("button", { name: "Send", exact: true });
  const files = composer.locator('input[type="file"]:not([accept])');
  await to.fill("first@example.test");
  await to.press("Enter");
  await composer.getByPlaceholder("Subject").fill("Contract");
  await files.setInputFiles(
    ["offer.txt", "internal-costs.txt"].map((name) => ({
      name,
      mimeType: "text/plain",
      buffer:
        name === "internal-costs.txt"
          ? Buffer.alloc(4 * 1024 * 1024, "x")
          : Buffer.from(name),
    }))
  );
  await expect(
    composer.getByText("30-day link", { exact: true })
  ).toBeVisible();

  const submitted = (suffix: string) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith(suffix)
    );

  const original = submitted("/messages");
  await send.click();
  const mailboxId = "mbx_demo_personal";
  const { conversationId } = await (await original).json();
  await page.goto(`/mail/${mailboxId}/sent/${conversationId}`);
  await page.getByRole("button", { name: "More actions" }).last().click();
  await page.getByRole("menuitem", { name: "Forward this message" }).click();

  await expect(
    composer.getByText("30-day link", { exact: true })
  ).toBeVisible();

  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      response.url().includes("/api/mail/drafts/") &&
      response.ok()
  );

  await composer
    .getByRole("button", { name: "Remove internal-costs.txt" })
    .click();
  await saved;
  await expect(composer.getByText("30-day link", { exact: true })).toHaveCount(
    0
  );
  await expect(page).toHaveURL(/compose=new-drf_/u);
  await page.reload();
  await expect(
    composer.getByRole("button", { name: "Remove offer.txt" })
  ).toBeVisible();
  await expect(
    composer.getByRole("button", { name: "Remove internal-costs.txt" })
  ).toHaveCount(0);
  await to.fill("client@example.test");
  await to.press("Enter");
  await files.setInputFiles({
    name: "terms.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Terms"),
  });
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  const sent = submitted("/forward");
  await send.click();
  const response = await sent;
  expect(response.status()).toBe(201);
  const forwarded = await response.json();

  const conversation = await page.request.get(
    `/api/mail/conversations/${forwarded.conversationId}?mailboxId=${mailboxId}`
  );

  expect(await conversation.json()).toMatchObject({
    messages: [
      {
        attachments: [
          expect.objectContaining({ filename: "terms.txt" }),
          expect.objectContaining({ filename: "offer.txt" }),
        ],
      },
    ],
  });
});
