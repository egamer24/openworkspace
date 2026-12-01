import { describe, expect, it } from "bun:test";

import { shareAccepted } from "../../src/share/share-accepts.ts";

describe("which share targets take what was shared", () => {
  const cases: [
    string,
    Parameters<typeof shareAccepted>[0],
    Parameters<typeof shareAccepted>[1],
    boolean,
  ][] = [
    [
      "text to a text target",
      { text: true },
      { fileTypes: [], hasText: true },
      true,
    ],
    [
      "text to a files-only target",
      { files: ["*/*"] },
      { fileTypes: [], hasText: true },
      false,
    ],
    [
      "nothing at all",
      { text: true, files: ["*/*"] },
      { fileTypes: [], hasText: false },
      false,
    ],
    [
      "an image to image/*",
      { files: ["image/*"] },
      { fileTypes: ["image/png"], hasText: false },
      true,
    ],
    [
      "a type in capitals, with parameters",
      { files: ["text/plain"] },
      { fileTypes: ["TEXT/Plain; charset=utf-8"], hasText: false },
      true,
    ],
    [
      "a pattern in capitals",
      { files: ["Image/*"] },
      { fileTypes: ["image/jpeg"], hasText: false },
      true,
    ],
    [
      "image/* is not imagex/",
      { files: ["image/*"] },
      { fileTypes: ["imagex/png"], hasText: false },
      false,
    ],
    [
      "one file of two not taken",
      { files: ["image/*"] },
      { fileTypes: ["image/png", "application/pdf"], hasText: false },
      false,
    ],
    [
      "each file by some pattern",
      { files: ["image/*", "application/pdf"] },
      { fileTypes: ["image/png", "application/pdf"], hasText: false },
      true,
    ],
    [
      "a file of no known type to image/*",
      { files: ["image/*"] },
      { fileTypes: [""], hasText: false },
      false,
    ],
    [
      "a file of no known type to */*",
      { files: ["*/*"] },
      { fileTypes: [""], hasText: false },
      true,
    ],
    [
      "a file of no known type to *",
      { files: ["*"] },
      { fileTypes: [""], hasText: false },
      true,
    ],
    [
      "files to a text-only target, text too",
      { text: true },
      { fileTypes: ["text/plain"], hasText: true },
      false,
    ],
    [
      "files with text to a files target",
      { files: ["text/*"] },
      { fileTypes: ["text/csv"], hasText: true },
      true,
    ],
  ];

  for (const [name, accepts, shared, expected] of cases) {
    it(name, () => {
      expect(shareAccepted(accepts, shared)).toBe(expected);
    });
  }
});
