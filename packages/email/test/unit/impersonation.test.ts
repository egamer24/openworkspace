import { describe, expect, it } from "bun:test";

import {
  decodePunycodeLabel,
  embeddedAddress,
  impersonatedName,
  lookalikeOf,
  protectedNames,
} from "@open-workspace/email/worker/mail/impersonation.ts";

describe("decodePunycodeLabel", () => {
  it.each([
    ["mnchen-3ya", "münchen"],
    ["e1afmkfd", "пример"],
    ["80ak6aa92e", "аррӏе"],
    ["nrthwind-nbh", "nоrthwind"],
    ["nrthwind-zdg", "nοrthwind"],
    ["p1ai", "рф"],
    ["", ""],
    ["abc-", "abc"],
    ["mnchen-3y", null],
    ["mnchen-3y!", null],
    ["ü-3ya", null],
  ])("%j → %j", (label, expected) => {
    expect(decodePunycodeLabel(label)).toBe(expected);
  });
});

describe("lookalikeOf", () => {
  const workspace = ["northwind.com", "ibm.com", "hp.com", "example.com"];

  it.each([
    ["northwind.net", "northwind.net", "northwind.com"],
    ["NORTHWIND.CO.UK", "northwind.co.uk", "northwind.com"],
    ["mail.northwind.io", "mail.northwind.io", "northwind.com"],
    ["n0rthwind.com", "n0rthwind.com", "northwind.com"],
    ["northvvind.com", "northvvind.com", "northwind.com"],
    ["nortlnwind.com", "nortlnwind.com", "northwind.com"],
    ["northwlnd.com", "northwlnd.com", "northwind.com"],
    ["nortwind.com", "nortwind.com", "northwind.com"],
    ["nrthwnd.com", "nrthwnd.com", "northwind.com"],
    ["northwind-com.net", "northwind-com.net", "northwind.com"],
    ["xn--nrthwind-nbh.com", "nоrthwind.com", "northwind.com"],
    ["xn--northwnd-yhh.com", "northwіnd.com", "northwind.com"],
    ["xn--nrthwind-zdg.com", "nοrthwind.com", "northwind.com"],
    ["XN--NRTHWIND-N4A.COM", "nörthwind.com", "northwind.com"],
    ["1bm.com", "1bm.com", "ibm.com"],
    ["ibm.net", "ibm.net", "ibm.com"],
    ["examp1e.com", "examp1e.com", "example.com"],
    ["exarnple.com", "exarnple.com", "example.com"],
    ["еxample.com", "еxample.com", "example.com"],
    ["xn--xample-2of.com", "еxample.com", "example.com"],
    ["xn--exmple-4nf.com", "exаmple.com", "example.com"],
    ["xn--ml-6kctd8d6a.com", "ехаmрlе.com", "example.com"],
    ["xn--exmple-cua.com", "exämple.com", "example.com"],
    ["EXAMP1E.COM", "examp1e.com", "example.com"],
  ])("%j imitates", (sender, domain, resembles) => {
    expect(lookalikeOf(sender, workspace)).toEqual({ domain, resembles });
  });

  it.each([
    [null],
    ["northwind.com"],
    ["mail.northwind.com"],
    ["NorthWind.com"],
    ["nthwnd.com"],
    ["example.com"],
    ["ibn.com"],
    ["ibmx.com"],
    ["hp.net"],
    ["hq.com"],
    ["xn--zzzzzzzzzz.com"],
    ["counterexample.com"],
    ["example-shop.com"],
    ["wikipedia.org"],
  ])("%j imitates nothing", (sender) => {
    expect(lookalikeOf(sender, workspace)).toBeNull();
  });
});

describe("impersonatedName", () => {
  const names = protectedNames([
    "Anna Petrova",
    "  Boris   Ivanov ",
    "Support",
    "Al",
    null,
  ]);

  it.each([
    ["Anna Petrova", "Anna Petrova"],
    ["anna   petrova", "Anna Petrova"],
    ["ANNA-PETROVA", "Anna Petrova"],
    ['"Anna Petrova"', "Anna Petrova"],
    ["Ａｎｎａ Ｐｅｔｒｏｖａ", "Anna Petrova"],
    ["Аnnа Реtrоvа", "Anna Petrova"],
    ["Boris Ivanov", "Boris Ivanov"],
    ["Anna", null],
    ["Anna Petrova (Finance)", null],
    ["Support", null],
    ["Al", null],
    ["", null],
    [null, null],
  ])("%j → %j", (displayName, expected) => {
    expect(impersonatedName(displayName, names)).toBe(expected);
  });

  // Look-alikes in any script, invisible characters and compatibility forms
  // are the same name; names that differ by an accent, a vowel sign or a
  // letter that only looks similar in another case are other people.
  it.each([
    ["Anna Petrova", "Аnnа Реtrоvа", "Anna Petrova"],
    ["Anna Petrova", "Аnnа Petrova", "Anna Petrova"],
    ["Анна Петрова", "Aнна Пeтрова", "Анна Петрова"],
    ["Isaac Hope", "Іѕаас Һоре", "Isaac Hope"],
    ["Joe Cox", "Јое Сох", "Joe Cox"],
    ["Anna Petrova", "Anna Pe\u200Btrova", "Anna Petrova"],
    ["Anna Petrova", "Anna Pe\u00ADtrova", "Anna Petrova"],
    ["Anna Petrova", "Anna Pe\u2060trova", "Anna Petrova"],
    ["Anna Petrova", "Anna Pe\uFE0Ftrova", "Anna Petrova"],
    ["Anna Petrova", "Ａｎｎａ Ｐｅｔｒｏｖａ", "Anna Petrova"],
    ["Nikos Papas", "Νikοs Ρapas", "Nikos Papas"],
    ["Анна Петрова", "Анна Петрова", "Анна Петрова"],
    ["Νίκος Παπάς", "Νίκος Παπάς", "Νίκος Παπάς"],
    ["राम शर्मा", "राम शर्मा", "राम शर्मा"],
    ["Nguyễn Văn Hùng", "Nguyễn Văn Hưng", null],
    ["Nguyễn Văn Hùng", "Nguyen Van Hung", null],
    ["Nguyen Van Hung", "Nguyễn Văn Hùng", null],
    ["राम शर्मा", "रमा शर्मा", null],
    ["Ian Chen", "Lan Chen", null],
    ["Clara Weber", "Dara Weber", null],
    ["Anna Petrova", "Анна Петрова", null],
    ["Анна Петрова", "Anna Petrova", null],
    ["Сергей Орлов", "Сергей Орлова", null],
    ["Сергей Орлов", "Серёжа Орлов", null],
    ["Сергей Орлов", "Сергей Орлин", null],
    ["Сергей Орлов", "Олег Орлов", null],
  ])("%j: %j → %j", (internal, displayName, expected) => {
    expect(impersonatedName(displayName, protectedNames([internal]))).toBe(
      expected
    );
  });
});

describe("embeddedAddress", () => {
  it.each([
    ["ceo@northwind.com", "x@elsewhere.example", "ceo@northwind.com"],
    ['"CEO@Northwind.com"', "x@elsewhere.example", "CEO@Northwind.com"],
    [
      "Anna (anna@northwind.com via Chat)",
      "x@elsewhere.example",
      "anna@northwind.com",
    ],
    ["Anna <anna@northwind.com>", "x@elsewhere.example", "anna@northwind.com"],
    ["CEO@Northwind.com", "ceo@northwind.com", null],
    ["Anna Petrova", "x@elsewhere.example", null],
    ["anna@localhost", "x@elsewhere.example", null],
    ["@northwind.com", "x@elsewhere.example", null],
    [null, "x@elsewhere.example", null],
  ])("%j from %j → %j", (displayName, fromAddress, expected) => {
    expect(embeddedAddress(displayName, fromAddress)).toBe(expected);
  });
});
