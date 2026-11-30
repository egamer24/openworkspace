import { Hono } from "hono";

// Bundling the manifest import pins the check to the deployed Worker's version.
import { version as current } from "../../package.json" with { type: "json" };
import type { AppEnv } from "../env";
import { githubReleasesAnswer, newerReleases } from "./releases";
import type { GithubRelease } from "./releases";

const RELEASES_URL =
  "https://api.github.com/repos/iivankin/openworkspace/releases?per_page=30";

type ReleaseCheck =
  | { failed: true }
  | { failed: false; releases: GithubRelease[] };

async function fetchPage(page: number) {
  const url = page === 1 ? RELEASES_URL : `${RELEASES_URL}&page=${page}`;

  // Cloudflare's cache keeps GitHub's answers in the colo: an hour, so a
  // release shows within one, and a failure for twenty minutes, since GitHub
  // allows 60 unauthenticated requests an hour per IP and Workers share
  // egress IPs.
  const response = await fetch(url, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "OpenWorkspace",
    },
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: { "200-299": 60 * 60, "400-599": 20 * 60 },
    },
  });

  if (!response.ok) throw new Error(`GitHub releases: ${response.status}`);

  return {
    releases: githubReleasesAnswer.parse(await response.json()),
    hasNext: response.headers.get("link")?.includes('rel="next"'),
  };
}

async function fetchReleases() {
  const releases: GithubRelease[] = [];

  // GitHub paginates by date. A later page can still contain a higher version.
  for (let page = 1; ; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- the previous page says whether the next exists
    const result = await fetchPage(page);
    releases.push(...result.releases);

    if (!result.hasNext) return releases;
  }
}

async function checkReleases() {
  try {
    const check: ReleaseCheck = {
      failed: false,
      releases: await fetchReleases(),
    };

    return check;
  } catch (error) {
    console.error("Update check failed", error);
    const check: ReleaseCheck = { failed: true };

    return check;
  }
}

// The parent admin guard reserves this section for workspace administrators.
export const updateAdminRoutes = new Hono<AppEnv>().get("/", async (c) => {
  const check = await checkReleases();
  const releases = check.failed ? [] : newerReleases(current, check.releases);

  return c.json({
    ok: true as const,
    // No newer release is known only because GitHub couldn't be asked.
    checkFailed: check.failed,
    current,
    latest: releases[0]?.version ?? current,
    releases,
  });
});
