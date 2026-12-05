import { beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import {
  dmarcReportXml,
  gzipOf,
  tlsReportJson,
  zipOf,
} from "../fixtures/reports.ts";
import { bootstrapAdmin } from "./mail-flow-helpers.ts";
import { env, hooks, useFreshWorkspace, worker } from "./workspace.ts";

useFreshWorkspace();

let cookie = "";

/** Yesterday, UTC: a report's period is a day that has ended. */
const day = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000;

beforeAll(async () => {
  cookie = await bootstrapAdmin();
});

/** A report as a sender mails it: From its own domain, which DMARC passed or not, with one attachment. */
function reportMessage(input: {
  from: string;
  to: string;
  verified: boolean;
  type: string;
  filename: string;
  content: Uint8Array;
}) {
  const domain = input.from.split("@")[1];
  const boundary = "report-boundary";

  return [
    "Received: from mail-sor-f41.google.com (209.85.220.41)",
    `        by cloudflare-email.net (cloudflare) id ${crypto.randomUUID().slice(0, 12)}`,
    `        for <${input.to}>; Wed, 02 Dec 2026 04:00:00 +0000`,
    `Authentication-Results: mx.cloudflare.net; dmarc=${input.verified ? "pass" : "fail"} header.from=${domain} policy.dmarc=reject; spf=${input.verified ? "pass" : "fail"} smtp.mailfrom=${input.from}`,
    `From: ${input.from}`,
    `To: ${input.to}`,
    "Subject: Report Domain: example.test",
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/report; report-type=tlsrpt; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain",
    "",
    "This is an aggregate report.",
    `--${boundary}`,
    `Content-Type: ${input.type}; name="${input.filename}"`,
    `Content-Disposition: attachment; filename="${input.filename}"`,
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(input.content).toString("base64"),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

const summary = z.object({
  tls: z.array(
    z.object({
      domain: z.string(),
      reports: z.number(),
      passed: z.number(),
      failed: z.number(),
      failures: z.array(
        z.object({
          result: z.string(),
          count: z.number(),
          reporter: z.string(),
        })
      ),
    })
  ),
  dmarc: z.array(
    z.object({
      domain: z.string(),
      reports: z.number(),
      policy: z.object({ value: z.string(), reporter: z.string() }).nullable(),
      passed: z.number(),
      failed: z.number(),
      sources: z.array(
        z.object({ ip: z.string(), messages: z.number(), failed: z.number() })
      ),
    })
  ),
});

async function reports() {
  const response = await worker.fetch(
    new Request("http://example.test/api/mail/reports", {
      headers: { cookie },
    })
  );

  expect(response.status).toBe(200);

  return summary.parse(await response.json());
}

async function deliver(message: Parameters<typeof reportMessage>[0]) {
  const { rejection } = await hooks.email({
    from: message.from,
    to: message.to,
    raw: reportMessage(message),
  });

  expect(rejection).toBeUndefined();
}

const reportCount = async () =>
  Number(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM mail_delivery_reports"
    ).first("n")
  );

describe("delivery reports", () => {
  it("reads a TLS report mailed to tls-reports@, once", async () => {
    const tls = {
      from: "noreply-smtp-tls-reporting@google.com",
      to: "tls-reports@example.test",
      verified: true,
      type: "application/tlsrpt+gzip",
      filename: "google.com!example.test!1796428800!1796515199.json.gz",
      content: gzipOf(tlsReportJson({ domain: "example.test", day })),
    };

    await deliver(tls);
    // The same report again (a sender's retry) is not counted twice.
    await deliver(tls);

    const { tls: domains } = await reports();

    expect(domains.find((domain) => domain.domain === "example.test")).toEqual({
      domain: "example.test",
      reports: 1,
      passed: 120,
      failed: 2,
      failures: [
        expect.objectContaining({
          result: "certificate-expired",
          count: 2,
          reporter: "google.com",
        }),
      ],
    });
  });

  it("counts every policy a TLS report gives one domain", async () => {
    const report = JSON.parse(tlsReportJson({ domain: "secondary.test", day }));
    const [sts] = report.policies;

    report.policies.push({
      ...sts,
      policy: { ...sts.policy, "policy-type": "no-policy-found" },
      summary: {
        "total-successful-session-count": 5,
        "total-failure-session-count": 0,
      },
      "failure-details": [],
    });

    await deliver({
      from: "noreply-smtp-tls-reporting@google.com",
      to: "tls-reports@secondary.test",
      verified: true,
      type: "application/tlsrpt+gzip",
      filename: "two-policies.json.gz",
      content: gzipOf(JSON.stringify(report)),
    });

    const { tls } = await reports();

    expect(tls.find((domain) => domain.domain === "secondary.test")).toEqual(
      expect.objectContaining({ reports: 1, passed: 125, failed: 2 })
    );
  });

  it("reads DMARC reports zipped or gzipped, failing senders first", async () => {
    await deliver({
      from: "noreply-dmarc-support@google.com",
      to: "dmarc-reports@secondary.test",
      verified: true,
      type: "application/zip",
      filename: "google.com!secondary.test!1796428800!1796515199.zip",
      content: zipOf(
        "google.com!secondary.test!1796428800!1796515199.xml",
        dmarcReportXml({ domain: "secondary.test", day, reportId: "g-1" })
      ),
    });
    await deliver({
      from: "dmarcreport@microsoft.com",
      to: "dmarc-reports@secondary.test",
      verified: true,
      type: "application/gzip",
      filename: "enterprise.protection.outlook.com!secondary.test.xml.gz",
      content: gzipOf(
        dmarcReportXml({
          day,
          domain: "secondary.test",
          reportId: "m-1",
          namespace: true,
        })
      ),
    });

    const { dmarc } = await reports();

    expect(dmarc.find((domain) => domain.domain === "secondary.test")).toEqual({
      domain: "secondary.test",
      reports: 2,
      policy: expect.objectContaining({ value: "reject" }),
      passed: 80,
      failed: 6,
      sources: [
        expect.objectContaining({ ip: "198.51.100.7", messages: 6, failed: 6 }),
        expect.objectContaining({ ip: "104.30.0.1", messages: 80, failed: 0 }),
      ],
    });
  });

  it("reads reports even where a catch-all takes every other address", async () => {
    await env.DB.prepare(
      "UPDATE mailboxes SET catch_all = 1 WHERE local_part = 'admin' AND domain = 'example.test'"
    ).run();

    const before = await reportCount();

    await deliver({
      from: "noreply-smtp-tls-reporting@google.com",
      to: "tls-reports@example.test",
      verified: true,
      type: "application/tlsrpt+gzip",
      filename: "next.json.gz",
      content: gzipOf(
        tlsReportJson({ domain: "example.test", day, reportId: "next-day" })
      ),
    });

    expect(await reportCount()).toBe(before + 1);

    await env.DB.prepare(
      "UPDATE mailboxes SET catch_all = 0 WHERE local_part = 'admin' AND domain = 'example.test'"
    ).run();
  });

  it("reads a report in the Latin-1 its XML declares", async () => {
    const before = await reportCount();

    const xml = dmarcReportXml({
      domain: "example.test",
      day,
      reportId: "latin-1",
    })
      .replace('encoding="UTF-8"', 'encoding="ISO-8859-1"')
      .replace("<org_name>google.com", "<org_name>Müller GmbH");

    await deliver({
      from: "dmarc@mueller.example",
      to: "dmarc-reports@example.test",
      verified: true,
      type: "application/gzip",
      filename: "latin-1.xml.gz",
      content: gzipOf(Buffer.from(xml, "latin1")),
    });

    expect(await reportCount()).toBe(before + 1);
  });

  it("drops reports DMARC didn't verify, about other domains, or of a period not over", async () => {
    const before = await reportCount();

    await deliver({
      from: "noreply-dmarc-support@google.com",
      to: "dmarc-reports@example.test",
      verified: false,
      type: "application/zip",
      filename: "forged.zip",
      content: zipOf(
        "forged.xml",
        dmarcReportXml({ domain: "example.test", day, reportId: "forged" })
      ),
    });
    await deliver({
      from: "noreply-dmarc-support@google.com",
      to: "dmarc-reports@example.test",
      verified: true,
      type: "application/zip",
      filename: "other.zip",
      content: zipOf(
        "other.xml",
        dmarcReportXml({ domain: "elsewhere.example", day, reportId: "other" })
      ),
    });

    await deliver({
      from: "noreply-dmarc-support@google.com",
      to: "dmarc-reports@example.test",
      verified: true,
      type: "application/zip",
      filename: "future.zip",
      content: zipOf(
        "future.xml",
        dmarcReportXml({
          domain: "example.test",
          day,
          reportId: "future",
        }).replace(/<end>\d+<\/end>/u, "<end>253402300799</end>")
      ),
    });

    expect(await reportCount()).toBe(before);
  });
});
