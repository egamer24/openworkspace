import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OAuthSession } from "../../import/oauth.ts";
import type { Fetch } from "../../import/oauth.ts";
import { failureKind, Workspace } from "../../import/workspace.ts";

const origin = "https://workspace.example";

/**
 * A workspace that rotates refresh tokens as the real one does: a second
 * use of a refresh token is refused. `accepted` is the access token its
 * API takes.
 */
function rotatingWorkspace() {
  let refreshToken = "refresh-1";
  let accepted = "access-2";
  const exchanges: string[] = [];

  const fetchImpl = async (input: string, init?: RequestInit) => {
    const url = new URL(input);

    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
      });
    }

    if (url.pathname === "/oauth/token") {
      const used = new URLSearchParams(String(init?.body)).get("refresh_token");
      exchanges.push(used ?? "");
      // Let a second request that needs a refresh run alongside this one.
      await Bun.sleep(10);

      if (used !== refreshToken) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }

      const next = exchanges.length + 1;
      refreshToken = `refresh-${next}`;
      accepted = `access-${next + 1}`;

      return Response.json({
        access_token: accepted,
        refresh_token: refreshToken,
        expires_in: 600,
      });
    }

    const authorization = new Headers(init?.headers).get("authorization");

    return authorization === `Bearer ${accepted}`
      ? Response.json({ ok: true })
      : Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
  };

  return { fetchImpl, exchanges };
}

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function storedSignIn() {
  const dir = mkdtempSync(join(tmpdir(), "oauth-test-"));
  dirs.push(dir);
  const credentialsPath = join(dir, "credentials.json");

  // A stored sign-in whose access token the workspace no longer takes.
  writeFileSync(
    credentialsPath,
    JSON.stringify({
      [`${origin} mail.import`]: {
        clientId: "client",
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: Date.now() + 600_000,
        scope: "mail.import",
      },
    })
  );

  return credentialsPath;
}

/** A session from a stored sign-in: `credentialsPath`'s, or a new one of its own. */
function signedIn(fetchImpl: Fetch, credentialsPath = storedSignIn()) {
  return OAuthSession.login({
    workspace: origin,
    scopes: ["mail.import"],
    fetch: fetchImpl,
    credentialsPath,
  });
}

describe("the import's sign-in", () => {
  it("refreshes once for requests refused together, so the rotation never sees a reuse", async () => {
    const { fetchImpl, exchanges } = rotatingWorkspace();
    const session = await signedIn(fetchImpl);
    const workspace = new Workspace(origin, session, fetchImpl);

    const responses = await Promise.all(
      [1, 2, 3].map(() => workspace.request("/api/mail/import/mailboxes"))
    );

    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200,
    ]);
    expect(exchanges).toEqual(["refresh-1"]);
  });

  it("ends the run when the workspace refuses the refresh", async () => {
    const { fetchImpl } = rotatingWorkspace();
    const session = await signedIn(fetchImpl);
    // Another program used the refresh token first.
    await session.refresh();

    const stale = await signedIn(fetchImpl);
    let failure;

    try {
      await stale.refresh();
    } catch (error) {
      failure = error;
    }

    expect(failureKind(failure)).toBe("fatal");
  });

  it("takes the token another import refreshed instead of reusing its refresh token", async () => {
    const { fetchImpl, exchanges } = rotatingWorkspace();
    // Two imports at once (imap and mbox, say) from one stored sign-in.
    const credentialsPath = storedSignIn();
    const first = await signedIn(fetchImpl, credentialsPath);
    const second = await signedIn(fetchImpl, credentialsPath);

    const refreshed = await first.refresh("access-1");

    expect(await second.refresh("access-1")).toBe(refreshed);
    expect(exchanges).toEqual(["refresh-1"]);
  });

  it("lets one of two imports refreshing at the same moment refresh", async () => {
    const { fetchImpl, exchanges } = rotatingWorkspace();
    const credentialsPath = storedSignIn();
    const first = await signedIn(fetchImpl, credentialsPath);
    const second = await signedIn(fetchImpl, credentialsPath);

    // Both reach the refresh at once, each with the stored refresh token.
    const tokens = await Promise.all([
      first.refresh("access-1"),
      second.refresh("access-1"),
    ]);

    expect(exchanges).toEqual(["refresh-1"]);
    expect(tokens).toEqual(["access-3", "access-3"]);
  });
});
