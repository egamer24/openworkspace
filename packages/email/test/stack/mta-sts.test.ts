import { afterEach, describe, expect, it } from "bun:test";

import { internet } from "@open-workspace/core/testing";

import { useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

const POLICY_URL = "https://mta-sts.mx.cloudflare.net/.well-known/mta-sts.txt";

const POLICY =
  "version: STSv1\nmode: enforce\nmx: *.mx.cloudflare.net\nmax_age: 86400\n";

const policyAt = (host: string) =>
  worker.fetch(new Request(`http://${host}/.well-known/mta-sts.txt`));

describe("MTA-STS", () => {
  afterEach(() => internet.reset());

  it("serves Email Routing's policy at mta-sts.<domain>, and nowhere else", async () => {
    internet.handle((request) =>
      request.url === POLICY_URL ? new Response(POLICY) : undefined
    );

    const served = await policyAt("mta-sts.example.test");

    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toStartWith("text/plain");
    expect(await served.text()).toBe(POLICY);

    const elsewhere = await policyAt("example.test");

    expect(elsewhere.status).toBe(404);
    await elsewhere.body?.cancel();
  });

  it("serves nothing else of the workspace at mta-sts.<domain>", async () => {
    const response = await worker.fetch(
      new Request("http://mta-sts.example.test/api/bootstrap")
    );

    expect(response.status).toBe(404);
    await response.body?.cancel();
  });

  it("says the policy is unavailable when Cloudflare's is, rather than serving another", async () => {
    internet.handle((request) =>
      request.url === POLICY_URL
        ? new Response("unavailable", { status: 503 })
        : undefined
    );

    const served = await policyAt("mta-sts.example.test");

    expect(served.status).toBe(502);
    await served.body?.cancel();
  });
});
