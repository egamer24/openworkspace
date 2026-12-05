import { describe, expect, it } from "bun:test";

import { mergeTags, txtContent, txtText } from "../../alchemy/tag-records";

const ours = "mailto:dmarc-reports@example.com";

describe("mergeTags", () => {
  it.each([
    [
      "a new record",
      { existing: null, defaults: { p: "none" }, append: { rua: [ours] } },
      `v=DMARC1; p=none; rua=${ours}`,
    ],
    [
      "a record's own policy kept, its tags in order",
      {
        existing: "v=DMARC1; p=reject; adkim=s;",
        defaults: { p: "none" },
        append: { rua: [ours] },
      },
      `v=DMARC1; p=reject; adkim=s; rua=${ours}`,
    ],
    [
      "a policy the record lacked, right after the version",
      {
        existing: "v=DMARC1; rua=mailto:x@dmarc.example",
        defaults: { p: "none" },
        append: { rua: [ours] },
      },
      `v=DMARC1; p=none; rua=mailto:x@dmarc.example,${ours}`,
    ],
    [
      "a policy set over the record's",
      {
        existing: "v=DMARC1; p=none",
        set: { p: "reject" },
        append: { rua: [ours] },
      },
      `v=DMARC1; p=reject; rua=${ours}`,
    ],
    [
      "others' report addresses kept, ours not doubled",
      {
        existing: `v=DMARC1; p=reject; rua=mailto:x@dmarc.example,${ours.toUpperCase()}`,
        append: { rua: [ours] },
      },
      `v=DMARC1; p=reject; rua=mailto:x@dmarc.example,${ours.toUpperCase()}`,
    ],
    [
      "an extra address taken back when it goes",
      {
        existing: `v=DMARC1; p=reject; rua=${ours},mailto:old@extra.example`,
        append: { rua: [ours] },
        retract: { rua: [ours, "mailto:old@extra.example"] },
      },
      `v=DMARC1; p=reject; rua=${ours}`,
    ],
    [
      "the tag gone when nothing is left in it",
      {
        existing: `v=DMARC1; p=reject; rua=${ours}`,
        retract: { rua: [ours] },
      },
      "v=DMARC1; p=reject",
    ],
    [
      "tag names in any case, spaces around",
      {
        existing: "V = DMARC1 ;P= quarantine ; RUA = mailto:a@b.example",
        append: { rua: [ours] },
      },
      `v=DMARC1; p=quarantine; rua=mailto:a@b.example,${ours}`,
    ],
  ])("writes %s", (_, input, expected) => {
    expect(mergeTags({ version: "DMARC1", ...input })).toBe(expected);
  });
});

describe("txtText", () => {
  it.each([
    ['"v=DMARC1; p=reject;"', "v=DMARC1; p=reject;"],
    [
      '"v=DMARC1; p=reject; " "rua=mailto:a@b.example"',
      "v=DMARC1; p=reject; rua=mailto:a@b.example",
    ],
    [
      "v=TLSRPTv1; rua=mailto:a@b.example",
      "v=TLSRPTv1; rua=mailto:a@b.example",
    ],
  ])("reads %s", (input, expected) => {
    expect(txtText(input)).toBe(expected);
  });
});

describe("txtContent", () => {
  it.each([
    ["v=DMARC1; p=none", '"v=DMARC1; p=none"'],
    ["a".repeat(255), `"${"a".repeat(255)}"`],
    ["a".repeat(300), `"${"a".repeat(255)}" "${"a".repeat(45)}"`],
  ])("writes %s", (input, expected) => {
    expect(txtContent(input)).toBe(expected);
    expect(txtText(expected)).toBe(input);
  });
});
