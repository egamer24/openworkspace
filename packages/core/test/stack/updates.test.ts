import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import corePackage from "../../package.json" with { type: "json" };
import { required } from "../../shared/invariant.ts";
import { corePermissions } from "../../shared/workspace.ts";
import { env, useFreshWorkspace, worker } from "../../testing/client.ts";
import { internet } from "../../testing/internet.ts";

useFreshWorkspace();

const origin = "http://example.test";

const releasesUrl =
  "https://api.github.com/repos/iivankin/openworkspace/releases?per_page=30";

let adminCookie = "";
let memberCookie = "";

const updates = z.object({
  checkFailed: z.boolean(),
  current: z.string(),
  latest: z.string(),
  releases: z.array(
    z.object({ version: z.string(), date: z.string(), notes: z.string() })
  ),
});

const sessionCookie = (response: Response) =>
  required(
    response.headers.get("set-cookie")?.split(";", 1)[0],
    "signing in sets a session cookie"
  );

/*
 * GitHub's answers are kept by Cloudflare's cache (`cf.cacheTtlByStatus` on
 * the fetch), which the local runtime doesn't apply: every check here asks
 * GitHub, and how long an answer is kept isn't tested.
 */
function getUpdates(cookie: string) {
  return worker.fetch(
    new Request(`${origin}/api/admin/updates`, { headers: { cookie } })
  );
}

/** A version some way past the running one, so it stays newer after releases. */
function ahead(minor: number) {
  const [major] = corePackage.version.split(".");

  return `${Number(major) + 1}.${minor}.0`;
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Update Admin",
        email: "update-admin@example.test",
      }),
    })
  );

  expect(bootstrap.status).toBe(200);
  adminCookie = sessionCookie(bootstrap);
  // A member who may manage everything a member can be given, but isn't an administrator.
  await env.DB.prepare(
    "INSERT INTO users (email, id, name, role, status, permissions) VALUES (?1 || '@example.test', ?1, ?, 'member', 'active', ?)"
  )
    .bind(
      "usr_update_member",
      "Update Member",
      JSON.stringify(corePermissions.map((permission) => permission.id))
    )
    .run();

  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: "usr_update_member" }),
    })
  );

  expect(login.status).toBe(200);
  memberCookie = sessionCookie(login);
});

describe("the update check in Administration", () => {
  it("is for administrators only", async () => {
    const response = await getUpdates(memberCookie);
    expect(response.status).toBe(403);
    expect(await getUpdates("")).toHaveProperty("status", 401);
  });

  it("says the check failed when GitHub fails", async () => {
    internet.handle((request) =>
      request.target.href === releasesUrl
        ? new Response("rate limited", { status: 403 })
        : undefined
    );

    const failed = {
      checkFailed: true,
      current: corePackage.version,
      latest: corePackage.version,
      releases: [],
    };

    const response = await getUpdates(adminCookie);
    expect(response.status).toBe(200);
    expect(updates.parse(await response.json())).toEqual(failed);
  });

  it("lists the newer stable releases from GitHub, newest first", async () => {
    const secondPage = `${releasesUrl}&page=2`;
    internet.handle(({ target }) => {
      if (target.href === releasesUrl) {
        return Response.json(
          [
            {
              tag_name: `v${ahead(0)}`,
              draft: false,
              prerelease: false,
              published_at: "2026-11-19T10:00:00Z",
              body: "### Added\n- First",
            },
          ],
          { headers: { link: `<${secondPage}>; rel="next"` } }
        );
      }

      if (target.href === secondPage) {
        return Response.json([
          {
            tag_name: `v${ahead(1)}`,
            draft: false,
            prerelease: false,
            published_at: "2026-11-20T10:00:00Z",
            body: "### Fixed\n- Second",
          },
        ]);
      }
    });

    const expected = {
      checkFailed: false,
      current: corePackage.version,
      latest: ahead(1),
      releases: [
        {
          version: ahead(1),
          date: "2026-11-20T10:00:00Z",
          notes: "### Fixed\n- Second",
        },
        {
          version: ahead(0),
          date: "2026-11-19T10:00:00Z",
          notes: "### Added\n- First",
        },
      ],
    };

    const response = await getUpdates(adminCookie);
    expect(response.status).toBe(200);
    expect(updates.parse(await response.json())).toEqual(expected);

    const request = required(
      internet.requests.find(({ url }) => url === releasesUrl),
      "the Worker asks GitHub"
    );

    expect(request.headers.get("user-agent")).toBe("OpenWorkspace");
  });
});
