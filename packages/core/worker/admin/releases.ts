import { z } from "zod";

/** The fields this reads of an item of GitHub's "list releases" answer. */
const githubRelease = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.string().nullable(),
  body: z.string().nullable(),
});

export type GithubRelease = z.infer<typeof githubRelease>;

/** GitHub's "list releases" answer; an item it can't read is left out. */
export const githubReleasesAnswer = z
  .array(githubRelease.nullable().catch(null))
  .transform((items) => items.filter((item) => item !== null));

/** major.minor.patch, and whether a prerelease suffix follows. */
function parseVersion(value: string) {
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/u.exec(value);

  if (!match) return null;

  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: Boolean(match[4]),
  };
}

/**
 * The stable releases in GitHub's answer newer than `current`, newest first.
 * Drafts, prereleases and tags that aren't v<major>.<minor>.<patch> are
 * left out; so is everything when `current` isn't a version.
 */
export function newerReleases(
  current: string,
  releases: readonly GithubRelease[]
) {
  const running = parseVersion(current);

  if (!running) return [];

  const newer = releases.flatMap((release) => {
    if (
      release.draft ||
      release.prerelease ||
      !release.tag_name.startsWith("v")
    ) {
      return [];
    }

    const version = parseVersion(release.tag_name.slice(1));

    if (!version || version.prerelease) return [];
    const order = compareParts(version.parts, running.parts);

    // A release of the version a prerelease leads up to is newer than it.
    if (order < 0 || (order === 0 && !running.prerelease)) return [];

    return [
      {
        parts: version.parts,
        release: {
          version: version.parts.join("."),
          date: release.published_at ?? "",
          notes: release.body ?? "",
        },
      },
    ];
  });

  return newer
    .toSorted((a, b) => compareParts(b.parts, a.parts))
    .map(({ release }) => release);
}

function compareParts(a: readonly number[], b: readonly number[]) {
  for (const [index, value] of a.entries()) {
    const other = b[index] ?? 0;

    if (value !== other) return value - other;
  }

  return 0;
}
