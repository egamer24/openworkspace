import { describe, expect, it } from "bun:test";

import {
  callbackUrl,
  canonicalJson,
  isWebhookSecret,
} from "../../worker/events/webhook-rules.ts";

const base64Of = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64");

describe("MCP event webhooks", () => {
  it("deliver only to https URLs on a public host, in one spelling", () => {
    expect(
      Object.fromEntries(
        [
          "https://hooks.example.com/mcp",
          "https://HOOKS.example.com:443/mcp?x=1",
          "http://hooks.example.com/mcp",
          "https://hooks.example.com/mcp#frag",
          "https://user:pass@hooks.example.com/mcp",
          "https://127.0.0.1/mcp",
          "https://[::1]/mcp",
          "https://10.0.0.8/mcp",
          "https://localhost/mcp",
          "https://metadata.google.internal/",
          "ftp://hooks.example.com/",
          "not a url",
          `https://hooks.example.com/${"a".repeat(2048)}`,
        ].map((url) => [url.slice(0, 60), callbackUrl(url)])
      )
    ).toEqual({
      "https://hooks.example.com/mcp": "https://hooks.example.com/mcp",
      "https://HOOKS.example.com:443/mcp?x=1":
        "https://hooks.example.com/mcp?x=1",
      "http://hooks.example.com/mcp": null,
      "https://hooks.example.com/mcp#frag": null,
      "https://user:pass@hooks.example.com/mcp": null,
      "https://127.0.0.1/mcp": null,
      "https://[::1]/mcp": null,
      "https://10.0.0.8/mcp": null,
      "https://localhost/mcp": null,
      "https://metadata.google.internal/": null,
      "ftp://hooks.example.com/": null,
      "not a url": null,
      "https://hooks.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa": null,
    });
  });

  it("take a whsec_ secret of 24 to 64 random bytes only", () => {
    expect(
      [
        `whsec_${base64Of(24)}`,
        `whsec_${base64Of(32)}`,
        `whsec_${base64Of(64)}`,
        `whsec_${base64Of(23)}`,
        `whsec_${base64Of(65)}`,
        base64Of(32),
        "whsec_",
        "whsec_not*base64",
        `whsec_${base64Of(32).replace(/[=]+$/u, "")}!`,
      ].map(isWebhookSecret)
    ).toEqual([true, true, true, false, false, false, false, false, false]);
  });

  it("key arguments by their JSON with keys sorted", () => {
    expect(
      [
        { b: 1, a: [2, { d: null, c: "x" }] },
        { a: [2, { c: "x", d: null }], b: 1 },
        ["u", "https://h/", { from: "a@b" }],
        "text",
        null,
      ].map(canonicalJson)
    ).toEqual([
      '{"a":[2,{"c":"x","d":null}],"b":1}',
      '{"a":[2,{"c":"x","d":null}],"b":1}',
      '["u","https://h/",{"from":"a@b"}]',
      '"text"',
      "null",
    ]);
  });
});
