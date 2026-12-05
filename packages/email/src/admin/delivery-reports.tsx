import {
  DelayedFallback,
  Skeleton,
  queryErrorBlocksContent,
  adminPanelClass,
  AdminPanelBody,
  AdminPanelHeader,
  AdminQueryError,
} from "@open-workspace/core/ui";
import { useQuery } from "@tanstack/react-query";
import { LockKeyhole, ShieldCheck } from "lucide-react";

import { deliveryReportsQuery } from "../settings/settings-queries";

const numberFormat = new Intl.NumberFormat("en");

function formatDay(value: number) {
  return new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(
    new Date(value)
  );
}

/** "12,345 of 12,400": part of a whole. */
function share(part: number, whole: number) {
  return `${numberFormat.format(part)} of ${numberFormat.format(whole)}`;
}

const listClass =
  "divide-border/70 border-border divide-y rounded-lg border text-sm";

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}

function TlsReports({
  domains,
}: {
  domains: {
    domain: string;
    reports: number;
    detailed: number;
    passed: number;
    failed: number;
    failures: {
      result: string;
      mx: string | null;
      sendingIp: string | null;
      count: number;
      reporter: string;
      endsAt: number;
    }[];
  }[];
}) {
  if (domains.every((domain) => domain.reports === 0)) {
    return (
      <Empty>
        No TLS reports yet. Senders such as Gmail and Microsoft 365 send one a
        day, starting the day after a deploy turns MTA-STS on.
      </Empty>
    );
  }

  return (
    <div className="space-y-4">
      {domains.map((domain) => (
        <section key={domain.domain} aria-label={domain.domain}>
          <h3 className="mb-1.5 text-sm font-medium">{domain.domain}</h3>
          {domain.reports === 0 ? (
            <Empty>No reports.</Empty>
          ) : (
            <>
              <p className="text-muted-foreground mb-2 text-sm">
                {share(domain.passed, domain.passed + domain.failed)}{" "}
                connections used TLS.
                <Partial domain={domain} />
              </p>
              {domain.failures.length ? (
                <ul aria-label="TLS failures" className={listClass}>
                  {domain.failures.map((failure, index) => (
                    <li
                      // The same failure can repeat across reports.
                      // oxlint-disable-next-line react/no-array-index-key -- see above
                      key={index}
                      className="px-3.5 py-2.5"
                    >
                      <span className="block font-medium">
                        {failure.result} · {numberFormat.format(failure.count)}{" "}
                        connections
                      </span>
                      <span className="text-muted-foreground block text-xs break-all">
                        {failure.reporter} · {formatDay(failure.endsAt)}
                        {failure.mx ? ` · to ${failure.mx}` : ""}
                        {failure.sendingIp
                          ? ` · from ${failure.sendingIp}`
                          : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </section>
      ))}
    </div>
  );
}

/** Says the list below comes from only the newest of a domain's reports, when it does. */
function Partial({
  domain,
}: {
  domain: { reports: number; detailed: number };
}) {
  if (domain.detailed >= domain.reports) return null;

  return (
    <>
      {" "}
      The list comes from the newest {numberFormat.format(
        domain.detailed
      )} of{" "}
      {numberFormat.format(domain.reports)} reports.
    </>
  );
}

function DmarcReports({
  domains,
}: {
  domains: {
    domain: string;
    reports: number;
    detailed: number;
    policy: { value: string; reporter: string } | null;
    passed: number;
    failed: number;
    sources: {
      ip: string;
      messages: number;
      passed: number;
      failed: number;
      reporters: string[];
      lastSeen: number;
    }[];
  }[];
}) {
  if (domains.every((domain) => domain.reports === 0)) {
    return (
      <Empty>
        No DMARC reports yet. Receivers such as Gmail and Microsoft 365 send one
        a day, starting the day after a deploy adds the workspace to your DMARC
        records.
      </Empty>
    );
  }

  return (
    <div className="space-y-4">
      {domains.map((domain) => (
        <section key={domain.domain} aria-label={domain.domain}>
          <h3 className="mb-1.5 text-sm font-medium">{domain.domain}</h3>
          {domain.reports === 0 ? (
            <Empty>No reports.</Empty>
          ) : (
            <>
              <p className="text-muted-foreground mb-2 text-sm">
                {share(domain.passed, domain.passed + domain.failed)} messages
                sent as {domain.domain} passed DMARC
                {domain.policy
                  ? ` (policy: ${domain.policy.value}, as ${domain.policy.reporter} last saw it)`
                  : ""}
                . Senders that fail are either services you haven't set up for
                your domain, or someone else sending as you.
                <Partial domain={domain} />
              </p>
              <ul aria-label="Senders" className={listClass}>
                {domain.sources.map((source) => (
                  <li key={source.ip} className="px-3.5 py-2.5">
                    <span className="block font-medium">
                      {source.ip} ·{" "}
                      {source.failed
                        ? `${numberFormat.format(source.failed)} failed`
                        : "all passed"}
                    </span>
                    <span className="text-muted-foreground block text-xs">
                      {numberFormat.format(source.messages)} messages ·{" "}
                      {source.reporters.join(", ")} · last{" "}
                      {formatDay(source.lastSeen)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      ))}
    </div>
  );
}

/** Administration → Delivery reports: TLS reports and DMARC reports on the workspace's domains. */
export function DeliveryReports() {
  const status = useQuery(deliveryReportsQuery);
  const { data } = status;

  const body = (
    content: (loaded: NonNullable<typeof data>) => React.ReactNode
  ) => (
    <DelayedFallback
      pending={status.isPending}
      fallback={<Skeleton className="h-20" />}
    >
      {queryErrorBlocksContent(status) ? (
        <AdminQueryError
          query={status}
          message="The delivery reports couldn't be loaded."
        />
      ) : data ? (
        content(data)
      ) : null}
    </DelayedFallback>
  );

  return (
    <div className="max-w-4xl space-y-6">
      <div className={adminPanelClass}>
        <AdminPanelHeader
          Icon={LockKeyhole}
          title="Mail delivered to you"
          description={`Whether other servers delivered mail to your domains over TLS, as they reported it over the last ${data?.days ?? 30} days.`}
        />
        <AdminPanelBody>
          {body((loaded) => (
            <TlsReports domains={loaded.tls} />
          ))}
        </AdminPanelBody>
      </div>
      <div className={adminPanelClass}>
        <AdminPanelHeader
          Icon={ShieldCheck}
          title="Mail sent as you"
          description={`Who sent mail as your domains and whether it passed DMARC, as receivers reported it over the last ${data?.days ?? 30} days.`}
        />
        <AdminPanelBody>
          {body((loaded) => (
            <DmarcReports domains={loaded.dmarc} />
          ))}
        </AdminPanelBody>
      </div>
    </div>
  );
}
