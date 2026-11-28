import { describe, expect, it } from "bun:test";

import {
  conditionMatches,
  evaluateRules,
} from "@open-workspace/email/worker/mail/rules.ts";
import type {
  RuleAction,
  RuleCondition,
  RuleSubject,
} from "@open-workspace/email/worker/mail/rules.ts";

const people = (...addresses: string[]) =>
  addresses.map((address) => ({ address, name: null }));

function attachment(disposition: "attachment" | "inline") {
  return {
    id: "att_1",
    r2Key: "att_1",
    filename: "file.pdf",
    contentType: "application/pdf",
    size: 1,
    contentId: null,
    disposition,
    delivery: "attached" as const,
    downloadTokenHash: null,
    downloadExpiresAt: null,
  };
}

const email: RuleSubject = {
  fromJson: people("Billing@Shop.Example.net"),
  toJson: people("sam@example.test"),
  ccJson: people("team@example.test"),
  envelopeTo: "sam+orders@example.test",
  subject: "Your Receipt #42",
  listId: "Deals.Shop.example.net",
  attachmentsJson: [attachment("inline")],
};

describe("conditionMatches", () => {
  it.each<[RuleCondition, Partial<RuleSubject>, boolean]>([
    [{ type: "from", op: "contains", value: "billing@" }, {}, true],
    [{ type: "from", op: "contains", value: "SHOP.example" }, {}, true],
    [
      { type: "from", op: "contains", value: "billing@shop.example.org" },
      {},
      false,
    ],
    [
      { type: "from", op: "equals", value: "billing@shop.example.net" },
      {},
      true,
    ],
    [{ type: "from", op: "equals", value: "billing@shop.example" }, {}, false],
    [{ type: "from", op: "domain", value: "shop.example.net" }, {}, true],
    [{ type: "from", op: "domain", value: "@example.net" }, {}, true],
    [{ type: "from", op: "domain", value: "op.example.net" }, {}, false],
    [{ type: "from", op: "domain", value: "example" }, {}, false],
    [
      { type: "from", op: "domain", value: "shop.example.net" },
      { fromJson: people("x@evilshop.example.net") },
      false,
    ],
    [
      { type: "from", op: "contains", value: "billing" },
      { fromJson: people("anna@example.net", "billing@example.net") },
      true,
    ],
    [{ type: "recipient", op: "equals", value: "SAM@example.test" }, {}, true],
    [{ type: "recipient", op: "equals", value: "team@example.test" }, {}, true],
    [{ type: "recipient", op: "contains", value: "+orders" }, {}, true],
    [
      { type: "recipient", op: "contains", value: "+orders" },
      { envelopeTo: null },
      false,
    ],
    [{ type: "subject", op: "contains", value: "receipt #4" }, {}, true],
    [{ type: "subject", op: "equals", value: "your receipt #42" }, {}, true],
    [{ type: "subject", op: "equals", value: "receipt" }, {}, false],
    [{ type: "listId", op: "exists" }, {}, true],
    [{ type: "listId", op: "exists" }, { listId: null }, false],
    [{ type: "listId", op: "exists" }, { listId: "" }, false],
    [{ type: "listId", op: "contains", value: "deals.shop" }, {}, true],
    [{ type: "listId", op: "contains", value: "news" }, {}, false],
    [
      { type: "listId", op: "contains", value: "deals" },
      { listId: null },
      false,
    ],
    [{ type: "hasAttachment" }, {}, false],
    [{ type: "hasAttachment" }, { attachmentsJson: [] }, false],
    [
      { type: "hasAttachment" },
      { attachmentsJson: [attachment("inline"), attachment("attachment")] },
      true,
    ],
  ])("%j on %j → %p", (condition, changes, expected) => {
    expect(conditionMatches(condition, { ...email, ...changes })).toBe(
      expected
    );
  });
});

function rule(
  id: string,
  actions: RuleAction[],
  options: {
    match?: "all" | "any";
    conditions?: RuleCondition[];
    enabled?: boolean;
    stopProcessing?: boolean;
  } = {}
) {
  return {
    id,
    name: id,
    enabled: options.enabled ?? true,
    match: options.match ?? "all",
    conditions: options.conditions ?? [{ type: "listId", op: "exists" }],
    actions,
    stopProcessing: options.stopProcessing ?? false,
  };
}

const misses: RuleCondition = {
  type: "subject",
  op: "contains",
  value: "nope",
};

const hits: RuleCondition = {
  type: "subject",
  op: "contains",
  value: "receipt",
};

describe("evaluateRules", () => {
  const folderExists = (id: string) => id === "fld_a" || id === "fld_b";

  it("matches all conditions or any one of them", () => {
    expect(
      evaluateRules(
        [
          rule("all", [{ type: "archive" }], { conditions: [hits, misses] }),
          rule("any", [{ type: "markRead" }], {
            match: "any",
            conditions: [misses, hits],
          }),
          rule("none", [{ type: "trash" }], {
            match: "any",
            conditions: [misses],
          }),
        ],
        email,
        folderExists
      )
    ).toEqual({
      placement: null,
      notSpam: false,
      markRead: true,
      matchedRuleIds: ["any"],
    });
  });

  it("lets a later placement replace an earlier one; flags add up", () => {
    expect(
      evaluateRules(
        [
          rule("folder", [
            { type: "moveToFolder", folderId: "fld_a" },
            { type: "notSpam" },
          ]),
          rule("off", [{ type: "spam" }], { enabled: false }),
          rule("trash", [{ type: "trash" }, { type: "markRead" }]),
          rule("folder-b", [{ type: "moveToFolder", folderId: "fld_b" }]),
        ],
        email,
        folderExists
      )
    ).toEqual({
      placement: { type: "folder", folderId: "fld_b" },
      notSpam: true,
      markRead: true,
      matchedRuleIds: ["folder", "trash", "folder-b"],
    });
  });

  it("stops after a matching rule that says so, not after one that misses", () => {
    expect(
      evaluateRules(
        [
          rule("missed-stop", [{ type: "spam" }], {
            conditions: [misses],
            stopProcessing: true,
          }),
          rule("archive", [{ type: "archive" }], { stopProcessing: true }),
          rule("trash", [{ type: "trash" }]),
        ],
        email,
        folderExists
      )
    ).toEqual({
      placement: { type: "archive" },
      notSpam: false,
      markRead: false,
      matchedRuleIds: ["archive"],
    });
  });

  it("leaves mail no rule matches alone", () => {
    expect(
      evaluateRules(
        [rule("lists", [{ type: "archive" }])],
        {
          ...email,
          listId: null,
        },
        folderExists
      )
    ).toEqual({
      placement: null,
      notSpam: false,
      markRead: false,
      matchedRuleIds: [],
    });
  });
});
