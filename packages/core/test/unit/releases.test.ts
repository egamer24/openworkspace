import { describe, expect, it } from "bun:test";

import {
  githubReleasesAnswer,
  newerReleases,
} from "../../worker/admin/releases.ts";

function release(
  tag: string,
  extra: Partial<{ draft: boolean; prerelease: boolean }> = {}
) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-11-20T10:00:00Z",
    body: `notes ${tag}`,
    ...extra,
  };
}

describe("the releases Administration offers as updates", () => {
  const cases: [string, string, unknown, string[]][] = [
    [
      "newer stable tags, newest first by version, not by list order",
      "0.4.2",
      [
        release("v0.4.10"),
        release("v0.4.2"),
        release("v0.5.0"),
        release("v0.4.3"),
        release("v0.4.1"),
      ],
      ["0.5.0", "0.4.10", "0.4.3"],
    ],
    [
      "the running version itself is not newer",
      "0.4.2",
      [release("v0.4.2")],
      [],
    ],
    [
      "drafts and prereleases are skipped",
      "0.4.2",
      [
        release("v0.5.0", { draft: true }),
        release("v0.5.0-beta.1", { prerelease: true }),
        release("v0.6.0-rc.1"),
        release("v0.4.3"),
      ],
      ["0.4.3"],
    ],
    [
      "a release of the version a running prerelease leads to is newer",
      "0.5.0-beta.2",
      [release("v0.5.0"), release("v0.4.9")],
      ["0.5.0"],
    ],
    [
      "malformed tags and items are skipped",
      "0.4.2",
      [
        release("0.5.0"),
        release("v1"),
        release("v1.2"),
        release("v1.2.3.4"),
        release("v01.2.3"),
        release("release-2"),
        { tag_name: "v0.9.0" },
        null,
        "v0.9.0",
      ],
      [],
    ],
    [
      "a running version that isn't one finds nothing",
      "dev",
      [release("v9.0.0")],
      [],
    ],
  ];

  for (const [name, current, answer, expected] of cases) {
    it(name, () => {
      expect(
        newerReleases(current, githubReleasesAnswer.parse(answer)).map(
          (found) => found.version
        )
      ).toEqual(expected);
    });
  }

  it("keeps each release's date and notes", () => {
    expect(
      newerReleases("0.4.2", [
        { ...release("v0.4.3"), body: null, published_at: null },
        release("v0.5.0"),
      ])
    ).toEqual([
      {
        version: "0.5.0",
        date: "2026-11-20T10:00:00Z",
        notes: "notes v0.5.0",
      },
      { version: "0.4.3", date: "", notes: "" },
    ]);
  });
});
