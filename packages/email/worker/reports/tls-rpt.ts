import { z } from "zod";

/*
 * SMTP TLS reports (TLS-RPT, RFC 8460 §4): what a sender (Google,
 * Microsoft) saw delivering to the workspace's domains over a day, per
 * policy: how many sessions negotiated TLS and why the others failed.
 */

/** The most failure kinds a report keeps per policy; real ones have a few. */
const MAX_FAILURES = 100;

/** A count as large as a day's sessions could be; a sum of them stays exact. */
const count = z.number().int().min(0).max(1e12).catch(0);

const reportSchema = z.object({
  "organization-name": z.string().min(1).max(200),
  "report-id": z.string().min(1).max(200),
  "date-range": z.object({
    "start-datetime": z.iso.datetime({ offset: true }),
    "end-datetime": z.iso.datetime({ offset: true }),
  }),
  policies: z
    .array(
      z.object({
        policy: z.object({
          "policy-type": z.string().max(40),
          "policy-domain": z.string().min(1).max(253),
        }),
        summary: z.object({
          "total-successful-session-count": count,
          "total-failure-session-count": count,
        }),
        // Each failure on its own: one that isn't read leaves the rest.
        "failure-details": z
          .array(
            z
              .object({
                "result-type": z.string().max(80),
                "sending-mta-ip": z.string().max(64).optional(),
                "receiving-mx-hostname": z.string().max(253).optional(),
                "failed-session-count": count,
                "additional-information": z
                  .string()
                  .transform((detail) => detail.slice(0, 500))
                  .optional(),
              })
              .nullable()
              .catch(null)
          )
          .catch([])
          .default([]),
      })
    )
    .min(1)
    .max(50),
});

export type TlsReport = ReturnType<typeof parseTlsReport>;

/** A TLS report's JSON, or null when it isn't one. */
export function parseTlsReport(text: string) {
  let json: unknown;

  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }

  const parsed = reportSchema.safeParse(json);

  if (!parsed.success) return null;
  const report = parsed.data;

  return {
    reporter: report["organization-name"],
    reportId: report["report-id"],
    beginsAt: Date.parse(report["date-range"]["start-datetime"]),
    endsAt: Date.parse(report["date-range"]["end-datetime"]),
    policies: report.policies.map((entry) => ({
      domain: entry.policy["policy-domain"].toLowerCase().replace(/\.$/u, ""),
      type: entry.policy["policy-type"],
      passed: entry.summary["total-successful-session-count"],
      failed: entry.summary["total-failure-session-count"],
      failures: entry["failure-details"]
        .filter((failure) => failure !== null)
        .slice(0, MAX_FAILURES)
        .map((failure) => ({
          result: failure["result-type"],
          mx: failure["receiving-mx-hostname"] ?? null,
          sendingIp: failure["sending-mta-ip"] ?? null,
          count: failure["failed-session-count"],
          detail: failure["additional-information"] ?? null,
        })),
    })),
  };
}
