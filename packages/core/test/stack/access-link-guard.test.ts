import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import { mcpAccessToken } from "../../testing/mcp-oauth.ts";
import type { updateUserSchema } from "../../worker/admin/schemas.ts";
import { passkeyRegistration } from "../fixtures/passkey.ts";

useFreshWorkspace();

const origin = "http://example.test";
let adminCookie = "";

const count = async (sql: string, ...params: string[]) =>
  required(
    await env.DB.prepare(sql)
      .bind(...params)
      .first<{ n: number }>(),
    "count(*) returns a row"
  ).n;

const accessLinkResponse = z.object({
  accessLink: z.object({ userId: z.string(), url: z.string() }),
});

const registrationStart = z.object({
  options: z.object({
    challenge: z.string(),
    rp: z.object({ id: z.string().optional() }),
  }),
  challengeId: z.string(),
});

const errorResponse = z.object({ error: z.object({ message: z.string() }) });

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "sign-up sets a session cookie"
  );
});

/** An administrator's POST: an invitation's details, or none. */
function admin(path: string, json?: { name: string; email: string }) {
  const headers = new Headers({ cookie: adminCookie, origin });

  if (json !== undefined) headers.set("content-type", "application/json");

  return worker.fetch(
    new Request(`${origin}${path}`, {
      method: "POST",
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    })
  );
}

const tokenOf = (url: string) =>
  required(
    new URL(url).pathname.split("/").at(-1),
    "an access link ends in its token"
  );

async function invite(name: string) {
  const response = await admin("/api/admin/invitations", {
    name,
    email: `${name.toLowerCase()}@example.test`,
  });

  expect(response.status).toBe(201);

  const { accessLink } = accessLinkResponse.parse(await response.json());

  return { userId: accessLink.userId, token: tokenOf(accessLink.url) };
}

/** Starts a passkey registration with the link; finishing it is up to `finish`. */
async function start(kind: "invitation" | "recovery", token: string) {
  const options = await worker.fetch(
    new Request(`${origin}/api/auth/${kind}/${token}/options`, {
      method: "POST",
    })
  );

  expect(options.status).toBe(200);

  const started = registrationStart.parse(await options.json());

  const response = await passkeyRegistration(started.options, origin);

  return () =>
    worker.fetch(
      new Request(`${origin}/api/auth/${kind}/${token}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ challengeId: started.challengeId, response }),
      })
    );
}

async function expectRefused(response: Response) {
  expect(response.status).toBe(400);
  expect(errorResponse.parse(await response.json()).error.message).toBe(
    "Access link is invalid or expired"
  );
}

const passkeys = (userId: string) =>
  count(
    "SELECT count(*) AS n FROM passkey_credentials WHERE user_id = ?",
    userId
  );

const claims = (userId: string) =>
  count(
    "SELECT count(*) AS n FROM access_link_claims WHERE user_id = ?",
    userId
  );

describe("access-link redemption", () => {
  it("refuses a used link and stores nothing of the second redemption", async () => {
    const { userId, token } = await invite("Used");
    // Both ceremonies start while the link is unused; the second finishes after the first.
    const first = await start("invitation", token);
    const second = await start("invitation", token);
    expect((await first()).status).toBe(200);
    await expectRefused(await second());
    expect(await passkeys(userId)).toBe(1);
    expect(await claims(userId)).toBe(1);
  });

  it("refuses an expired invitation: no passkey, no claim, the person stays invited", async () => {
    const { userId, token } = await invite("Expired");
    const finish = await start("invitation", token);
    await env.DB.prepare(
      "UPDATE access_links SET expires_at = ? WHERE user_id = ?"
    )
      .bind(Date.now() - 1000, userId)
      .run();
    await expectRefused(await finish());
    expect(await passkeys(userId)).toBe(0);
    expect(await claims(userId)).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM users WHERE id = ? AND status = 'invited'",
        userId
      )
    ).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM access_links WHERE user_id = ? AND consumed_at IS NULL",
        userId
      )
    ).toBe(1);
  });

  it("refuses an invitation whose person was disabled meanwhile: they stay disabled", async () => {
    const { userId, token } = await invite("Disabled");
    const finish = await start("invitation", token);
    // Disabling sets the status first; the revocation that follows hasn't run yet.
    await env.DB.prepare("UPDATE users SET status = 'disabled' WHERE id = ?")
      .bind(userId)
      .run();
    await expectRefused(await finish());
    expect(await passkeys(userId)).toBe(0);
    expect(await claims(userId)).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM users WHERE id = ? AND status = 'disabled'",
        userId
      )
    ).toBe(1);
  });

  it("refuses an expired recovery link: the old passkey and sessions stay", async () => {
    const { userId, token } = await invite("Recovering");
    expect((await (await start("invitation", token))()).status).toBe(200);

    const [before] = (
      await env.DB.prepare(
        "SELECT credential_id FROM passkey_credentials WHERE user_id = ?"
      )
        .bind(userId)
        .all<{ credential_id: string }>()
    ).results;

    const sessions = await count(
      "SELECT count(*) AS n FROM sessions WHERE user_id = ?",
      userId
    );

    expect(sessions).toBeGreaterThan(0);

    const link = await admin(`/api/admin/users/${userId}/access-link`);
    expect(link.status).toBe(201);

    const recovery = tokenOf(
      accessLinkResponse.parse(await link.json()).accessLink.url
    );

    const finish = await start("recovery", recovery);
    await env.DB.prepare(
      "UPDATE access_links SET expires_at = ? WHERE user_id = ? AND kind = 'recovery'"
    )
      .bind(Date.now() - 1000, userId)
      .run();
    await expectRefused(await finish());

    const after = (
      await env.DB.prepare(
        "SELECT credential_id FROM passkey_credentials WHERE user_id = ?"
      )
        .bind(userId)
        .all<{ credential_id: string }>()
    ).results;

    expect(after).toEqual([
      required(before, "the invitation stored a passkey"),
    ]);
    expect(
      await count(
        "SELECT count(*) AS n FROM sessions WHERE user_id = ?",
        userId
      )
    ).toBe(sessions);
    expect(await claims(userId)).toBe(1);
  });

  it("lets exactly one of several concurrent redemptions through", async () => {
    const { userId, token } = await invite("Racing");

    const finishes = await Promise.all(
      Array.from({ length: 4 }, () => start("invitation", token))
    );

    const responses = await Promise.all(finishes.map((finish) => finish()));
    expect(
      responses.filter((response) => response.status === 200)
    ).toHaveLength(1);

    await Promise.all(
      responses.flatMap((response) =>
        response.status === 200 ? [] : [expectRefused(response)]
      )
    );

    expect(await passkeys(userId)).toBe(1);
    expect(await claims(userId)).toBe(1);
    expect(
      await count(
        "SELECT count(*) AS n FROM users WHERE id = ? AND status = 'active'",
        userId
      )
    ).toBe(1);
  });
});

describe("an app's access link", () => {
  /** An administrator's change to a person, as PATCH /users sends it. */
  async function change(
    userId: string,
    json: z.input<typeof updateUserSchema>
  ) {
    const response = await worker.fetch(
      new Request(`${origin}/api/admin/users/${userId}`, {
        method: "PATCH",
        headers: {
          cookie: adminCookie,
          origin,
          "content-type": "application/json",
        },
        body: JSON.stringify(json),
      })
    );

    expect(response.status).toBe(200);
    await response.body?.cancel();
  }

  const linkWith = (token: string, userId: string) =>
    worker.fetch(
      new Request(`${origin}/api/admin/users/${userId}/access-link`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      })
    );

  it("needs admin.access unless the person is a plain member", async () => {
    const invitedAdmin = await invite("Invitedadmin");
    const invitedManager = await invite("Invitedmanager");
    const plain = await invite("Plainmember");

    await change(invitedAdmin.userId, { role: "admin" });
    await change(invitedManager.userId, { permissions: ["manage_people"] });

    const { accessToken: people } = await mcpAccessToken(adminCookie, {
      scope: "admin.people",
    });

    const refused = await Promise.all(
      [invitedAdmin, invitedManager].map(({ userId }) =>
        linkWith(people, userId)
      )
    );

    for (const response of refused) {
      expect(response.status).toBe(403);
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="admin.access"'
      );
    }

    await Promise.all(refused.map((response) => response.body?.cancel()));

    // A plain member's lost invitation: what `import people` recovers.
    const recovered = await linkWith(people, plain.userId);
    expect(recovered.status).toBe(201);
    await recovered.body?.cancel();

    const { accessToken: access } = await mcpAccessToken(adminCookie, {
      scope: "admin.people admin.access",
    });

    const granted = await linkWith(access, invitedAdmin.userId);
    expect(granted.status).toBe(201);
    await granted.body?.cancel();
  });

  it("stops working once an administrator gives the person powers", async () => {
    const { userId } = await invite("Promoted");

    const { accessToken: people } = await mcpAccessToken(adminCookie, {
      scope: "admin.people",
    });

    const link = await linkWith(people, userId);
    expect(link.status).toBe(201);

    const token = tokenOf(
      accessLinkResponse.parse(await link.json()).accessLink.url
    );

    // A ceremony started before the change cannot finish after it, and
    // none starts.
    const finish = await start("invitation", token);
    await change(userId, { role: "admin" });
    expect((await finish()).status).toBe(400);
    expect(await passkeys(userId)).toBe(0);

    const options = await worker.fetch(
      new Request(`${origin}/api/auth/invitation/${token}/options`, {
        method: "POST",
      })
    );

    expect(options.status).toBe(400);
    expect(errorResponse.parse(await options.json()).error.message).toBe(
      "Invitation is invalid, has expired or was already accepted"
    );
    expect(
      await count(
        "SELECT count(*) AS n FROM access_links WHERE user_id = ? AND consumed_at IS NULL",
        userId
      )
    ).toBe(0);
  });

  it("a recovery link stops working once an administrator gives the person powers", async () => {
    const { userId, token: invitation } = await invite("Recoverable");
    expect((await (await start("invitation", invitation))()).status).toBe(200);

    // Recovering a plain member's account is what managing people allows.
    const { accessToken: people } = await mcpAccessToken(adminCookie, {
      scope: "admin.people admin.access",
    });

    const link = await linkWith(people, userId);
    expect(link.status).toBe(201);

    const token = tokenOf(
      accessLinkResponse.parse(await link.json()).accessLink.url
    );

    const finish = await start("recovery", token);
    await change(userId, { permissions: ["manage_people"] });
    expect((await finish()).status).toBe(400);
    expect(await passkeys(userId)).toBe(1);

    const options = await worker.fetch(
      new Request(`${origin}/api/auth/recovery/${token}/options`, {
        method: "POST",
      })
    );

    expect(options.status).toBe(400);
    expect(errorResponse.parse(await options.json()).error.message).toBe(
      "Recovery link is invalid or has expired"
    );
  });
});
