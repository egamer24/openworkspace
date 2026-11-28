import { expect, test } from "playwright/test";

test("opens web links in plain text and its quoted reply history", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Open seeded local demo" }).click();
  await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);

  const meeting = "https://meet.example.org/room?a=1&b=2";
  const agenda = "http://example.org/agenda";
  const mailbox = "mbx_demo_personal";

  const imported = await page.request.post(
    `/api/mail/import/mailboxes/${mailbox}/messages?seen=1&sourceId=meeting-${Date.now()}`,
    {
      headers: { "content-type": "message/rfc822" },
      data: [
        "From: Pat <pat@example.org>",
        "To: Sam <sam@demo.example>",
        "Subject: Meeting details",
        "Content-Type: text/plain; charset=utf-8",
        "",
        `Join here (${meeting}).`,
        "",
        "On Tuesday, Pat wrote:",
        `> Agenda: ${agenda}.`,
      ].join("\r\n"),
    }
  );

  expect(imported.ok()).toBe(true);
  const { conversationId } = await imported.json();
  await page.goto(`/mail/${mailbox}/inbox/${conversationId}`);

  const article = page.getByRole("article");
  const link = article.getByRole("link", { name: meeting, exact: true });
  await expect(link).toHaveAttribute("href", meeting);
  await expect(article).toContainText(`Join here (${meeting}).`);
  await page.context().route(meeting, (route) => route.fulfill({ body: "OK" }));
  const popup = page.waitForEvent("popup");
  await link.click();
  await expect(await popup).toHaveURL(meeting);
  await article.getByRole("button", { name: "Show quoted text" }).click();
  await expect(article.getByRole("link", { name: agenda })).toHaveAttribute(
    "href",
    agenda
  );
});
