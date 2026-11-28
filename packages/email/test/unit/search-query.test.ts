import { describe, expect, it } from "bun:test";

import { buildEmailSearchQuery } from "@open-workspace/email/worker/mail/search.ts";

describe("buildEmailSearchQuery", () => {
  it.each([
    ["", null],
    ["   \t\n", null],
    ['"*-()', null],
    ["invoice", '"invoice"*'],
    ["  invoice   march ", '"invoice"* AND "march"*'],
    ['"quarterly report"', '"quarterly"* AND "report"*'],
    ['say "hi', '"say"* AND "hi"*'],
    ['a""b', '"a"* AND "b"*'],
    ["invoice NEAR march", '"invoice"* AND "NEAR"* AND "march"*'],
    ["NEAR(invoice march, 2)", '"NEAR"* AND "invoice"* AND "march"* AND "2"*'],
    ["invoice OR march", '"invoice"* AND "OR"* AND "march"*'],
    ["inv*", '"inv"*'],
    ["-spam invoice", '"spam"* AND "invoice"*'],
    ["(invoice)", '"invoice"*'],
    ["subject:invoice", '"subject"* AND "invoice"*'],
    ["^start", '"start"*'],
    ["anna@example.net", '"anna"* AND "example"* AND "net"*'],
    ["invoice invoice INVOICE", '"invoice"* AND "INVOICE"*'],
    ["Ｉｎｖｏｉｃｅ", '"Invoice"*'],
    ["ﬁle", '"file"*'],
    ["счёт 2026", '"счёт"* AND "2026"*'],
    ["日本語", '"日本語"*'],
    ["éte", '"éte"*'],
  ])("%j → %j", (input, expected) => {
    expect(buildEmailSearchQuery(input)).toBe(expected);
  });

  it("keeps the first 24 distinct words", () => {
    const words = Array.from({ length: 30 }, (_, index) => `w${index}`);

    expect(buildEmailSearchQuery(["w0", ...words].join(" "))).toBe(
      '"w0"* AND "w1"* AND "w2"* AND "w3"* AND "w4"* AND "w5"* AND "w6"* AND "w7"* AND "w8"* AND "w9"* AND "w10"* AND "w11"* AND "w12"* AND "w13"* AND "w14"* AND "w15"* AND "w16"* AND "w17"* AND "w18"* AND "w19"* AND "w20"* AND "w21"* AND "w22"* AND "w23"*'
    );
  });
});
