import { shareToApp } from "@open-workspace/core/testing/e2e";
import { expect, test } from "playwright/test";
import { z } from "zod";

test("sharing to the app opens a new message with the text and files", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page.getByRole("button", { name: "New message" })).toBeVisible();

  // Mail's "New message" is the only target here, so /share goes straight on.
  await shareToApp(page, {
    title: "Trip ideas",
    text: "Look at this place",
    url: "https://example.com/cabin",
    files: [
      {
        name: "packing.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("Boots"),
      },
    ],
  });

  const composer = page.getByRole("dialog", { name: "New message" });
  await expect(composer.getByPlaceholder("Subject")).toHaveValue("Trip ideas");
  const body = composer.getByRole("textbox", { name: "Message body" });
  await expect(body).toContainText("Look at this place");
  await expect(body).toContainText("https://example.com/cabin");
  await expect(composer.getByText("Attached", { exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).not.toBe("/share");

  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("friend@example.test");
  await to.press("Enter");

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/mail/messages"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const response = await sent;
  expect(response.status()).toBe(201);

  const { conversationId } = z
    .object({ conversationId: z.string() })
    .parse(await response.json());

  await page.goto(`/mail/mbx_demo_personal/sent/${conversationId}`);
  await expect(
    page.getByRole("button", { name: "Preview packing.txt" })
  ).toBeVisible();

  // Handed over, the shared content is gone.
  await page.goto("/share");
  await expect(
    page.getByRole("heading", { name: "Nothing to share" })
  ).toBeVisible();
});
