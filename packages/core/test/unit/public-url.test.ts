import { describe, expect, it } from "bun:test";

import { assertPublicUrl } from "../../worker/lib/public-url.ts";

describe("public URLs", () => {
  it("refuse private and special addresses in every spelling the URL parser normalizes", () => {
    for (const url of [
      "http://127.0.0.1/a.png",
      "http://2130706433/a.png",
      "http://0x7f.1/a.png",
      "http://[::1]/a.png",
      "http://[::]/a.png",
      "http://[::ffff:7f00:1]/a.png",
      "http://[::ffff:127.0.0.1]/a.png",
      "http://[::ffff:a9fe:a9fe]/a.png",
      "http://[::ffff:0:a00:1]/a.png",
      "http://[::7f00:1]/a.png",
      "http://[64:ff9b::a9fe:a9fe]/a.png",
      "http://[2002:c0a8:101::1]/a.png",
      "http://[fd00::1]/a.png",
      "http://[fe80::1]/a.png",
      "http://[ff02::1]/a.png",
      "http://169.254.169.254/latest/meta-data",
      "http://100.64.0.1/a.png",
      "http://198.18.0.1/a.png",
      "http://224.0.0.1/a.png",
      "http://localhost./a.png",
      "http://metadata.google.internal/a.png",
    ]) {
      expect(() => assertPublicUrl(url), url).toThrow(
        "Remote host is not allowed"
      );
    }

    for (const url of [
      "https://images.example.net/a.png",
      "http://93.184.216.34/a.png",
      "http://[2606:4700::1111]/a.png",
      "http://[64:ff9b::5db8:d822]/a.png",
    ]) {
      expect(assertPublicUrl(url).toString()).toBe(new URL(url).toString());
    }
  });
});
