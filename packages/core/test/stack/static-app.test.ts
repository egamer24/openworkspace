import { expect, it } from "bun:test";

import { worker } from "../../testing/client.ts";

const page = { accept: "text/html,application/xhtml+xml" };

it.each(["/admin/people", "/saml/login/missing-request"])(
  "serves the app's index.html to a page load of %s",
  async (path) => {
    const response = await worker.fetch(`http://example.test${path}`, {
      headers: page,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain(`<div id="root"`);
  }
);

it("answers a missing /assets/ file with a 404, never index.html", async () => {
  const responses = await Promise.all(
    ["*/*", page.accept].map((accept) =>
      worker.fetch("http://example.test/assets/index-gone.js", {
        headers: { accept },
      })
    )
  );

  for (const response of responses) {
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).not.toContain("text/html");
  }
});

it("answers a body that isn't JSON with a 400", async () => {
  const response = await worker.fetch(
    "http://example.test/api/auth/mock/bootstrap",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    }
  );

  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    ok: false,
    error: { code: "BAD_REQUEST" },
  });
});
