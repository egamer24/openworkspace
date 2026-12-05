import { describe, expect, it } from "bun:test";

import { parseDmarcReport } from "../../worker/reports/dmarc";
import { MAX_REPORT_BYTES, reportBytes } from "../../worker/reports/formats";
import { parseTlsReport } from "../../worker/reports/tls-rpt";
import {
  dmarcReportXml,
  gzipOf,
  tlsReportJson,
  zipOf,
} from "../fixtures/reports";

const text = (bytes: Uint8Array | null) =>
  bytes ? new TextDecoder().decode(bytes) : null;

describe("reportBytes", () => {
  const xml = "<feedback>report</feedback>";

  it.each([
    ["plain", new TextEncoder().encode(xml), xml],
    ["gzip", gzipOf(xml), xml],
    ["zip, deflated", zipOf("report.xml", xml), xml],
    ["zip, stored", zipOf("report.xml", xml, true), xml],
    ["a zip cut short", zipOf("report.xml", xml).subarray(0, 40), null],
    [
      "a zip with no end record",
      zipOf("report.xml", xml).subarray(0, 60),
      null,
    ],
    ["gzip that isn't", new Uint8Array([0x1f, 0x8b, 1, 2, 3]), null],
  ])("reads %s", async (_, input, expected) => {
    expect(text(await reportBytes(input))).toBe(expected);
  });

  it.each([
    ["gzip", gzipOf("a".repeat(MAX_REPORT_BYTES + 1))],
    ["zip", zipOf("bomb.xml", "a".repeat(MAX_REPORT_BYTES + 1))],
    ["plain", new Uint8Array(MAX_REPORT_BYTES + 1)],
  ])("stops %s that expands past the limit", async (_, input) => {
    expect(await reportBytes(input)).toBeNull();
  });
});

describe("parseTlsReport", () => {
  it("reads a sender's report", () => {
    expect(parseTlsReport(tlsReportJson({ domain: "Example.COM." }))).toEqual({
      reporter: "Google Inc.",
      reportId: "2026-12-01T00:00:00Z_example",
      beginsAt: Date.UTC(2026, 11, 1),
      endsAt: Date.UTC(2026, 11, 1, 23, 59, 59),
      policies: [
        {
          domain: "example.com",
          type: "sts",
          passed: 120,
          failed: 2,
          failures: [
            {
              result: "certificate-expired",
              mx: "route1.mx.cloudflare.net",
              sendingIp: "209.85.220.41",
              count: 2,
              detail: null,
            },
          ],
        },
      ],
    });
  });

  it("keeps the failures it can read when one isn't", () => {
    const report = JSON.parse(tlsReportJson({ domain: "example.com" }));

    report.policies[0]["failure-details"].push(
      { "result-type": "x".repeat(81), "failed-session-count": 1 },
      {
        "result-type": "validation-failure",
        "failed-session-count": 3,
        "additional-information": "y".repeat(600),
      }
    );

    expect(
      parseTlsReport(JSON.stringify(report))?.policies[0]?.failures.map(
        (failure) => [failure.result, failure.count, failure.detail?.length]
      )
    ).toEqual([
      ["certificate-expired", 2, undefined],
      ["validation-failure", 3, 500],
    ]);
  });

  it.each([
    ["not JSON", "<html>"],
    [
      "no policies",
      JSON.stringify({
        "organization-name": "x",
        "report-id": "1",
        "date-range": {
          "start-datetime": "2026-12-01T00:00:00Z",
          "end-datetime": "2026-12-02T00:00:00Z",
        },
        policies: [],
      }),
    ],
    [
      "no date range",
      JSON.stringify({
        "organization-name": "x",
        "report-id": "1",
        policies: [],
      }),
    ],
  ])("refuses %s", (_, input) => {
    expect(parseTlsReport(input)).toBeNull();
  });
});

describe("parseDmarcReport", () => {
  const expected = {
    reporter: "google.com",
    reportId: "1234567890",
    beginsAt: 1_796_083_200_000,
    endsAt: 1_796_169_599_000,
    domain: "example.com",
    policy: "reject",
    sources: [
      {
        ip: "104.30.0.1",
        messages: 40,
        passed: true,
        dkim: true,
        spf: false,
        disposition: "none",
        headerFrom: "example.com",
      },
      {
        ip: "198.51.100.7",
        messages: 3,
        passed: false,
        dkim: false,
        spf: false,
        disposition: "reject",
        headerFrom: "example.com",
      },
    ],
  };

  it.each([
    ["RFC 7489's", false],
    ["DMARCbis's, with a namespace", true],
  ])("reads %s report", async (_, namespace) => {
    expect(
      await parseDmarcReport(
        dmarcReportXml({ domain: "example.com", namespace })
      )
    ).toEqual(expected);
  });

  it.each([
    ["not XML", "<feedback><unclosed></feedback"],
    ["another document", "<html><body/></html>"],
    [
      "an entity declaration",
      '<!DOCTYPE feedback [<!ENTITY x "y">]><feedback/>',
    ],
    [
      "no report id",
      dmarcReportXml({ domain: "example.com" }).replace(
        /<report_id>.*<\/report_id>/u,
        ""
      ),
    ],
  ])("refuses %s", async (_, input) => {
    expect(await parseDmarcReport(input)).toBeNull();
  });
});
