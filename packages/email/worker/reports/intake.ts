import {
  createDb,
  createId,
  emailDomain,
  normalizeEmail,
  workspaceDomains,
} from "@open-workspace/core/module";
import { and, countDistinct, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";

import { deliveryReports, mailboxes } from "../db/schema";
import { parseInboundAuthentication } from "../mail/auth-headers";
import { rawFromAddress, rawHeaderText } from "../mail/inbound";
import { organizationalDomain } from "../mail/org-domain";
import { parseDmarcReport } from "./dmarc";
import { reportBytes } from "./formats";
import { parseTlsReport } from "./tls-rpt";

/*
 * The addresses reports come to, on each of the workspace's domains: the
 * `rua` of its `_smtp._tls` and `_dmarc` records (alchemy/index.ts). A
 * report is read into D1, not delivered; an address someone made with the
 * same name gets its mail as before.
 */
type ReportKind = "tls" | "dmarc";

export const REPORT_ADDRESSES = new Map<string, ReportKind>([
  ["tls-reports", "tls"],
  ["dmarc-reports", "dmarc"],
]);

const DAY_MS = 24 * 60 * 60 * 1000;

/** A report message is a few kilobytes; Email Routing takes up to 25 MB. */
export const MAX_REPORT_MESSAGE_BYTES = 10 * 1024 * 1024;

/**
 * What kind of report an address on the workspace's domains takes, if any:
 * only a kind the deploy asks for (`Email({ mtaSts, dmarc })`), so with it
 * off the address is mail like any other.
 */
export function reportKind(
  env: Pick<Env, "DELIVERY_REPORTS">,
  recipient: string
) {
  const at = recipient.lastIndexOf("@");

  if (!workspaceDomains().includes(recipient.slice(at + 1))) return null;
  const kind = REPORT_ADDRESSES.get(recipient.slice(0, at));

  return kind && env.DELIVERY_REPORTS?.split(",").includes(kind) ? kind : null;
}

/** Whether an address of exactly this name exists (not a catch-all that would take it). */
export async function addressExists(binding: D1Database, recipient: string) {
  const at = recipient.lastIndexOf("@");

  const [row] = await createDb(binding)
    .select({ id: mailboxes.id })
    .from(mailboxes)
    .where(
      and(
        eq(mailboxes.domain, recipient.slice(at + 1)),
        eq(mailboxes.localPart, recipient.slice(0, at))
      )
    )
    .limit(1);

  return row !== undefined;
}

/** The sender's domain when DMARC passed for its From, as Cloudflare checked it; null otherwise. */
async function verifiedSenderDomain(raw: ArrayBuffer) {
  const from = await rawFromAddress(raw);

  if (!from) return null;

  const authentication = parseInboundAuthentication({
    raw: rawHeaderText(raw),
    fromAddress: from,
  });

  const domain = emailDomain(normalizeEmail(from));

  return authentication.dmarc?.result === "pass" &&
    authentication.dmarc.headerFrom === domain
    ? domain
    : null;
}

type Row = typeof deliveryReports.$inferInsert;

/** What every row of one message shares. */
type Received = Pick<Row, "reporterDomain" | "receivedAt">;

/** The failures a domain's TLS row keeps, from all its policies. */
const MAX_TLS_FAILURES = 100;

/** The sending IPs a DMARC row keeps, failing ones first. */
const MAX_DMARC_SOURCES = 50;

/**
 * Reports of a kind read in a day from one sender, and from new senders
 * together: a workspace's domains get one a day from each receiver that
 * reports. Anyone who passes DMARC for some domain can mail reports, so
 * one sender can't use up the day's, and senders seen on an earlier day
 * (Google, Microsoft) aren't held back by new ones.
 */
const MAX_SENDER_REPORTS_A_DAY_PER_DOMAIN = 20;
const MAX_REPORTS_A_DAY = 1000;

/** When reporting started: a report from before is made up. */
const EARLIEST_REPORT = Date.UTC(2000, 0, 1);

/** How long reports are kept: one older is pruned the hour it comes. */
export const KEPT_DAYS = 180;

/** Clocks a sender's ahead by, at most. */
const CLOCK_SKEW_MS = 60 * 60 * 1000;

/**
 * Whether a report's period could be real: it began after reporting did
 * and ended by when it came. One that ends in the future would never be
 * pruned and would always come first.
 */
function plausible(
  report: { beginsAt: number; endsAt: number },
  base: Received
) {
  return (
    Number.isFinite(report.beginsAt) &&
    Number.isFinite(report.endsAt) &&
    report.beginsAt >= EARLIEST_REPORT &&
    report.endsAt >= base.receivedAt.getTime() - KEPT_DAYS * DAY_MS &&
    report.beginsAt <= report.endsAt &&
    report.endsAt <= base.receivedAt.getTime() + CLOCK_SKEW_MS
  );
}

/** A report's XML as text, in the encoding its declaration names. */
function xmlText(bytes: Uint8Array) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const declared = /^<\?xml[^>]*encoding=["']([\w.-]+)["']/u.exec(head)?.[1];

  try {
    return new TextDecoder(declared ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

/** One row per domain: a report may cover it under more than one policy. */
function tlsRows(text: string, base: Received) {
  const report = parseTlsReport(text);

  if (!report || !plausible(report, base)) return [];
  const domains = workspaceDomains();

  const policies = report.policies.filter((policy) =>
    domains.includes(policy.domain)
  );

  return [...new Set(policies.map((policy) => policy.domain))].map((domain) => {
    const own = policies.filter((policy) => policy.domain === domain);

    return {
      ...base,
      id: createId("rpt"),
      kind: "tls" as const,
      domain,
      reporter: report.reporter,
      reportId: report.reportId,
      beginsAt: new Date(report.beginsAt),
      endsAt: new Date(report.endsAt),
      passed: own.reduce((sum, policy) => sum + policy.passed, 0),
      failed: own.reduce((sum, policy) => sum + policy.failed, 0),
      details: JSON.stringify({
        policyTypes: own.map((policy) => policy.type),
        failures: own
          .flatMap((policy) => policy.failures)
          .slice(0, MAX_TLS_FAILURES),
      }),
    } satisfies Row;
  });
}

async function dmarcRows(text: string, base: Received) {
  const report = await parseDmarcReport(text);

  if (
    !report ||
    !plausible(report, base) ||
    !workspaceDomains().includes(report.domain)
  ) {
    return [];
  }

  const passed = report.sources
    .filter((source) => source.passed)
    .reduce((sum, source) => sum + source.messages, 0);

  const failed = report.sources
    .filter((source) => !source.passed)
    .reduce((sum, source) => sum + source.messages, 0);

  return [
    {
      ...base,
      id: createId("rpt"),
      kind: "dmarc" as const,
      domain: report.domain,
      reporter: report.reporter,
      reportId: report.reportId,
      beginsAt: new Date(report.beginsAt),
      endsAt: new Date(report.endsAt),
      passed,
      failed,
      details: JSON.stringify({
        policy: report.policy,
        sources: report.sources
          .toSorted(
            (a, b) =>
              Number(a.passed) - Number(b.passed) || b.messages - a.messages
          )
          .slice(0, MAX_DMARC_SOURCES),
      }),
    } satisfies Row,
  ];
}

/** Whether an attachment may hold a report of `kind`, by its type or name. */
function mayHold(kind: ReportKind, mimeType: string, filename: string | null) {
  const type = mimeType.toLowerCase();
  const name = filename?.toLowerCase() ?? "";

  if (kind === "tls") {
    return (
      type.startsWith("application/tlsrpt") || /\.json(?:\.gz)?$/u.test(name)
    );
  }

  return /(?:zip|gzip|xml)/u.test(type) || /\.(?:zip|gz|xml)$/u.test(name);
}

/**
 * Reads a report mailed to `kind`'s address: only one whose From passed
 * DMARC (anyone can mail one; this says who did), and only what it says
 * about the workspace's own domains. A report seen before (by its sender
 * and id) is skipped. Nothing is bounced: a sender can't fix a report.
 */
export async function receiveReport(
  env: Env,
  kind: ReportKind,
  raw: ArrayBuffer
) {
  if (raw.byteLength > MAX_REPORT_MESSAGE_BYTES) return;

  const reporterDomain = await verifiedSenderDomain(raw);

  if (!reporterDomain) {
    console.warn(`A ${kind} report came from a sender DMARC didn't verify`);

    return;
  }

  const db = createDb(env.DB);
  const sender = organizationalDomain(reporterDomain) ?? reporterDomain;

  const today = and(
    eq(deliveryReports.kind, kind),
    gte(deliveryReports.receivedAt, new Date(Date.now() - DAY_MS))
  );

  // A sender, by organizational domain: its subdomains share its allowance.
  const fromSender = sql`(${deliveryReports.reporterDomain} = ${sender} or ${deliveryReports.reporterDomain} like ${`%.${sender}`})`;
  const reportKey = sql`${deliveryReports.reporterDomain} || ' ' || ${deliveryReports.reportId}`;

  const [read] = await db
    .select({
      all: countDistinct(reportKey),
      sender: countDistinct(sql`case when ${fromSender} then ${reportKey} end`),
    })
    .from(deliveryReports)
    .where(today);

  const overShared =
    (read?.all ?? 0) >= MAX_REPORTS_A_DAY &&
    !(await db
      .select({ id: deliveryReports.id })
      .from(deliveryReports)
      .where(
        and(
          eq(deliveryReports.kind, kind),
          lt(deliveryReports.receivedAt, new Date(Date.now() - DAY_MS)),
          fromSender
        )
      )
      .limit(1)
      .get());

  if (
    (read?.sender ?? 0) >=
      MAX_SENDER_REPORTS_A_DAY_PER_DOMAIN * workspaceDomains().length ||
    overShared
  ) {
    console.warn(
      `Too many ${kind} reports today; dropped one from ${reporterDomain}`
    );

    return;
  }

  const PostalMime = (await import("postal-mime")).default;
  const parsed = await PostalMime.parse(raw).catch(() => null);

  if (!parsed) return;

  const base = { reporterDomain, receivedAt: new Date() };
  const rows: Row[] = [];

  // Expanded bytes read so far: many small attachments can't add up to more.
  let expanded = 0;

  for (const attachment of parsed.attachments) {
    if (expanded > MAX_REPORT_MESSAGE_BYTES) break;

    if (!mayHold(kind, attachment.mimeType, attachment.filename)) continue;

    // postal-mime gives attachments as ArrayBuffers unless asked otherwise.
    const content = z.instanceof(ArrayBuffer).safeParse(attachment.content);

    if (!content.success) continue;

    // oxlint-disable-next-line eslint/no-await-in-loop -- a report has one attachment, rarely more
    const bytes = await reportBytes(new Uint8Array(content.data));

    if (!bytes) continue;
    expanded += bytes.byteLength;

    rows.push(
      ...(kind === "tls"
        ? tlsRows(new TextDecoder().decode(bytes), base)
        : // oxlint-disable-next-line eslint/no-await-in-loop -- see above
          await dmarcRows(xmlText(bytes), base))
    );
  }

  if (!rows.length) {
    console.warn(`A ${kind} report from ${reporterDomain} had nothing to read`);

    return;
  }

  // One statement a row: D1 binds at most 100 values to one.
  const [first, ...rest] = rows.map((row) =>
    db.insert(deliveryReports).values(row).onConflictDoNothing()
  );

  if (first) await db.batch([first, ...rest]);
}
