import { expect, test } from "playwright/test";

test("sends a named link and a link inserted at the cursor in both mail formats", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await page.getByRole("button", { name: "New message" }).click();
  const composer = page.getByRole("dialog", { name: "New message" });
  const to = composer.getByRole("combobox", { name: "To recipients" });
  await to.fill("maya@demo.example");
  await to.press("Enter");
  await composer
    .getByRole("textbox", { name: "Subject" })
    .fill("Meeting links");

  const body = composer.getByRole("textbox", { name: "Message body" });

  const addLink = async (url: string) => {
    await composer.getByRole("button", { name: "Link", exact: true }).click();
    await page.getByRole("textbox", { name: "Link URL" }).fill(url);
    await page.getByRole("button", { name: "Apply", exact: true }).click();
  };

  await body.fill("Join meeting");
  await body.press("Enter");
  await body.pressSequentially("See also: ");
  const firstLine = body.getByText("Join meeting", { exact: true });
  await firstLine.click();
  await body.press("End");
  await body.press("Shift+Home");
  await addLink("https://example.com/meeting");

  await expect(body).toBeFocused();
  await expect(
    body.getByRole("link", { name: "Join meeting" })
  ).toHaveAttribute("href", "https://example.com/meeting");
  await body.getByText("See also:", { exact: true }).click();
  await body.press("End");
  await addLink("https://example.com/contact");
  await expect(
    body.getByRole("link", { name: "Join meeting" })
  ).toHaveAttribute("href", "https://example.com/meeting");
  await expect(
    body.getByRole("link", { name: "https://example.com/contact" })
  ).toHaveAttribute("href", "https://example.com/contact");

  const submitted = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/mail/messages" &&
      response.request().method() === "POST"
  );

  await composer.getByRole("button", { name: "Send", exact: true }).click();
  const response = await submitted;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().bodyText).toBe(
    "Join meeting (https://example.com/meeting)\n\nSee also: https://example.com/contact"
  );
});
