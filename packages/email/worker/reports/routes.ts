import {
  createDb,
  oauthScope,
  requireAdmin,
  requireAuth,
  workspaceDomains,
} from "@open-workspace/core/module";
import type { AppEnv } from "@open-workspace/core/module";
import { WORKSPACE_SCOPE } from "@open-workspace/core/shared";
import { and, count, desc, eq, gte, lt, sum } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import { deliveryReports } from "../db/schema";
import { KEPT_DAYS } from "./intake";

const DAY_MS = 24 * 60 * 60 * 1000;

/** What Administration → Delivery reports shows. */
const SHOWN_DAYS = 30;

/** The most reports of a kind one answer reads: a domain gets a few a day from each sender. */
const MAX_REPORTS = 3000;

const tlsDetails = z.object({
  failures: z.array(
    z.object({
      result: z.string(),
      mx: z.string().nullable(),
      sendingIp: z.string().nullable(),
      count: z.number(),
      detail: z.string().nullable(),
    })
  ),
});

const dmarcDetails = z.object({
  policy: z.string(),
  sources: z.array(
    z.object({
      ip: z.string(),
      messages: z.number(),
      passed: z.boolean(),
      dkim: z.boolean(),
      spf: z.boolean(),
      disposition: z.string(),
      headerFrom: z.string(),
    })
  ),
});

type Report = typeof deliveryReports.$inferSelect;

/** A domain's reports of a kind over the window, all of them, counted in D1. */
type Totals = Map<string, { reports: number; passed: number; failed: number }>;

/** The senders shown for a domain: the most a page lists. */
const MAX_SHOWN_SOURCES = 100;

/** What every summary of a domain says: its totals, and how many reports its details come from. */
function domainTotals(totals: Totals, domain: string, own: Report[]) {
  return {
    ...(totals.get(domain) ?? { reports: 0, passed: 0, failed: 0 }),
    /** Fewer than `reports` when only the newest were read for details. */
    detailed: own.length,
  };
}

/** Per domain: TLS sessions to it, and each failure with who saw it when. */
function tlsSummary(reports: Report[], totals: Totals) {
  return workspaceDomains().map((domain) => {
    const own = reports.filter((report) => report.domain === domain);

    return {
      domain,
      ...domainTotals(totals, domain, own),
      failures: tlsFailures(own),
    };
  });
}

/** The failures shown for a domain: the most a page lists. */
const MAX_SHOWN_FAILURES = 100;

/**
 * A domain's TLS failures, one per result, MX and sending IP over all its
 * reports: how many, who saw them (the domains DMARC verified, not the
 * names reports give themselves), and when last. Most first.
 */
function tlsFailures(reports: Report[]) {
  const failures = new Map<
    string,
    {
      result: string;
      mx: string | null;
      sendingIp: string | null;
      detail: string | null;
      count: number;
      reporters: Set<string>;
      endsAt: number;
    }
  >();

  for (const report of reports) {
    for (const failure of tlsDetails.parse(JSON.parse(report.details))
      .failures) {
      const key = JSON.stringify([
        failure.result,
        failure.mx,
        failure.sendingIp,
      ]);

      const entry = failures.get(key) ?? {
        ...failure,
        count: 0,
        reporters: new Set<string>(),
        endsAt: 0,
      };

      entry.count += failure.count;
      entry.reporters.add(report.reporterDomain);
      entry.endsAt = Math.max(entry.endsAt, report.endsAt.getTime());
      failures.set(key, entry);
    }
  }

  return [...failures.values()]
    .toSorted((a, b) => b.count - a.count)
    .slice(0, MAX_SHOWN_FAILURES)
    .map(({ reporters, ...failure }) => ({
      ...failure,
      reporter: [...reporters].join(", "),
    }));
}

/** Per domain: mail sent as it, by sending IP, failing ones first. */
function dmarcSummary(reports: Report[], totals: Totals) {
  return workspaceDomains().map((domain) => {
    const own = reports.filter((report) => report.domain === domain);

    const sources = new Map<
      string,
      {
        ip: string;
        messages: number;
        passed: number;
        failed: number;
        reporters: Set<string>;
        lastSeen: number;
      }
    >();

    for (const report of own) {
      for (const source of dmarcDetails.parse(JSON.parse(report.details))
        .sources) {
        const entry = sources.get(source.ip) ?? {
          ip: source.ip,
          messages: 0,
          passed: 0,
          failed: 0,
          reporters: new Set<string>(),
          lastSeen: 0,
        };

        entry.messages += source.messages;

        if (source.passed) entry.passed += source.messages;
        else entry.failed += source.messages;

        entry.reporters.add(report.reporterDomain);
        entry.lastSeen = Math.max(entry.lastSeen, report.endsAt.getTime());
        sources.set(source.ip, entry);
      }
    }

    const latest = own[0];

    return {
      domain,
      ...domainTotals(totals, domain, own),
      // As the newest report gives it, and who sent that: anyone who passes
      // DMARC can send one.
      policy: latest
        ? {
            value: dmarcDetails.parse(JSON.parse(latest.details)).policy,
            reporter: latest.reporterDomain,
          }
        : null,
      sources: [...sources.values()]
        .map((source) => ({ ...source, reporters: [...source.reporters] }))
        .toSorted((a, b) => b.failed - a.failed || b.messages - a.messages)
        .slice(0, MAX_SHOWN_SOURCES),
    };
  });
}

/** Administration → Delivery reports, at /api/mail/reports: administrators only. */
export const deliveryReportRoutes = new Hono<AppEnv>()
  .use("*", requireAuth)
  .use("*", oauthScope(WORKSPACE_SCOPE))
  .use("*", requireAdmin)
  .get("/", async (c) => {
    const since = new Date(Date.now() - SHOWN_DAYS * DAY_MS);

    const db = createDb(c.env.DB);

    const ofKind = (kind: Report["kind"]) =>
      db
        .select()
        .from(deliveryReports)
        .where(
          and(
            eq(deliveryReports.kind, kind),
            gte(deliveryReports.endsAt, since)
          )
        )
        .orderBy(desc(deliveryReports.endsAt))
        .limit(MAX_REPORTS);

    const totals = await db
      .select({
        kind: deliveryReports.kind,
        domain: deliveryReports.domain,
        reports: count(),
        passed: sum(deliveryReports.passed).mapWith(Number),
        failed: sum(deliveryReports.failed).mapWith(Number),
      })
      .from(deliveryReports)
      .where(gte(deliveryReports.endsAt, since))
      .groupBy(deliveryReports.kind, deliveryReports.domain);

    const totalsOf = (kind: Report["kind"]) =>
      new Map(
        totals
          .filter((row) => row.kind === kind)
          .map(({ domain, reports, passed, failed }) => [
            domain,
            { reports, passed, failed },
          ])
      ) satisfies Totals;

    const [tls, dmarc] = await Promise.all([ofKind("tls"), ofKind("dmarc")]);

    return c.json({
      ok: true as const,
      days: SHOWN_DAYS,
      tls: tlsSummary(tls, totalsOf("tls")),
      dmarc: dmarcSummary(dmarc, totalsOf("dmarc")),
    });
  });

/** Forgets reports older than they are kept; hourly, with the module's other upkeep. */
export async function pruneDeliveryReports(binding: D1Database, now: Date) {
  await createDb(binding)
    .delete(deliveryReports)
    .where(
      lt(deliveryReports.endsAt, new Date(now.getTime() - KEPT_DAYS * DAY_MS))
    );
}
