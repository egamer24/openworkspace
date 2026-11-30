import { expect, test } from "playwright/test";

for (const format of ["plain", "Gmail HTML", "Apple Mail HTML"] as const) {
  test(`opens authored search hits before quoted copies and reveals ${format} quote-only hits`, async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByRole("button", { name: "Open seeded local demo" }).click();
    const inbox = "/mail/mbx_demo_personal";
    await expect(page).toHaveURL(/\/mail\/mbx_demo_personal$/u);
    const subject = "Delivery confirmation";
    const stamp = Date.now();
    const order = `lapislazuli${stamp}`;
    const point = `rivergate${stamp}`;
    const first = `The order code is ${order}.`;
    const quoted = `Collection point: ${point}.`;

    const messageId = (index: number) =>
      `<delivery-${stamp}-${index}@example.org>`;

    async function importMessage(index: number, text: string, html?: string) {
      const response = await page.request.post(
        `/api/mail/import/mailboxes/mbx_demo_personal/messages?seen=1&sourceId=delivery-${stamp}-${index}`,
        {
          headers: { "content-type": "message/rfc822" },
          data: [
            "From: Buyer <buyer@example.org>",
            "To: Sam <sam@demo.example>",
            `Subject: ${index ? "Re: " : ""}${subject}`,
            `Date: ${new Date(stamp + 1000 * index).toUTCString()}`,
            `Message-ID: ${messageId(index)}`,
            ...(index ? [`In-Reply-To: ${messageId(0)}`] : []),
            ...(html
              ? [
                  "MIME-Version: 1.0",
                  'Content-Type: multipart/alternative; boundary="mailparts"',
                  "",
                  "--mailparts",
                ]
              : []),
            "Content-Type: text/plain; charset=utf-8",
            "",
            text,
            ...(html
              ? [
                  "--mailparts",
                  "Content-Type: text/html; charset=utf-8",
                  "",
                  html,
                  "--mailparts--",
                ]
              : []),
          ].join("\r\n"),
        }
      );

      expect(response.ok()).toBe(true);
    }

    async function openHit(term: string) {
      await page
        .getByPlaceholder("Search in Inbox", { exact: true })
        .filter({ visible: true })
        .fill(term);
      await page
        .getByRole("listitem")
        .filter({ hasText: term })
        .getByRole("button", { name: /^Open Delivery confirmation/u })
        .click();
    }

    const original = `${first} <a href="https://example.org/collection">${quoted}</a>`;

    const replies = {
      "Gmail HTML": `<div class="gmail_quote">On Tuesday, Buyer wrote:<blockquote>${original}</blockquote></div>`,
      "Apple Mail HTML": `<div>On Tuesday, Buyer wrote:</div><blockquote type="cite">${original}</blockquote>`,
    };

    await importMessage(0, first);
    await importMessage(
      1,
      `Thanks, received.\r\n\r\nOn Tuesday, Buyer wrote:\r\n> ${first}\r\n> ${quoted}`,
      format === "plain"
        ? undefined
        : `<div>Thanks, received.</div>${replies[format]}`
    );
    await openHit(order);
    await expect(page).toHaveURL(/match=/u);
    await expect(
      page.getByRole("article").getByText(first, { exact: true })
    ).toBeVisible();
    // A collapsed message can also show its text as a preview.
    await expect(
      page.locator('[data-expanded="true"]').filter({ hasText: first })
    ).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Show quoted text" })
    ).toBeVisible();

    await page.goto(inbox);
    await openHit(point);
    const html = page.frameLocator("iframe[title^='HTML body']");
    const plainQuote = page.getByRole("blockquote").filter({ hasText: quoted });

    // A plain reply shows the quote as a blockquote, an HTML one as its link.
    const [quote, reply, plainQuotes, href] =
      format === "plain"
        ? [plainQuote, page.getByRole("article").last(), 1, null]
        : [
            html.getByRole("link", { name: quoted }),
            html.locator("body"),
            0,
            "https://example.org/collection",
          ];

    await expect(plainQuote).toHaveCount(plainQuotes);
    await expect(quote).toBeVisible();
    expect(await quote.getAttribute("href")).toBe(href);
    await page.reload();
    await expect(quote).toBeVisible();
    await page.getByRole("button", { name: "Hide quoted text" }).click();
    await expect(quote).toBeHidden();

    await expect(reply.getByText("Thanks, received.")).toBeVisible();

    await page.getByRole("button", { name: "Show quoted text" }).click();
    await expect(quote).toBeVisible();
  });
}
