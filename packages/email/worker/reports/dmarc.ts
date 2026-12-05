/*
 * DMARC aggregate reports (RFC 7489 Appendix C, and DMARCbis, which only
 * adds a namespace): what a receiver (Google, Microsoft) saw arriving From
 * the workspace's domains over a day, per sending IP: how many messages,
 * whether DKIM and SPF passed aligned, and what it did with them. Mail
 * that fails from an IP that isn't yours is someone sending as you.
 */

type XmlElement = import("@xmldom/xmldom").Element;

/** A value no longer than `max`, or null: a report's fields are short, and kept. */
const short = (value: string | null, max: number) =>
  value !== null && value.length <= max ? value : null;

/** Child elements named `name`, whatever their namespace. */
function children(parent: XmlElement, name: string) {
  return Array.from(parent.childNodes).filter(
    (node): node is XmlElement => node.nodeType === 1 && node.localName === name
  );
}

function child(parent: XmlElement | undefined, name: string) {
  return parent ? children(parent, name)[0] : undefined;
}

/** The trimmed text of the element at `path` below `parent`, or null. */
function text(parent: XmlElement | undefined, ...path: string[]) {
  let element = parent;

  for (const name of path) element = child(element, name);

  return element?.textContent?.trim() || null;
}

function wholeNumber(value: string | null) {
  return value && /^\d{1,15}$/u.test(value) ? Number(value) : null;
}

const pass = (value: string | null) => value?.toLowerCase() === "pass";

export type DmarcReport = NonNullable<
  Awaited<ReturnType<typeof parseDmarcReport>>
>;

/** A DMARC aggregate report's XML, or null when it isn't one. */
export async function parseDmarcReport(xml: string) {
  // Nothing declared expands or reaches out.
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) return null;

  const { DOMParser } = await import("@xmldom/xmldom");
  let root: XmlElement | null;

  try {
    root = new DOMParser({
      // A warning (a replacement character, say) still leaves the report.
      onError: (level) => {
        if (level !== "warning") throw new Error("Invalid XML");
      },
    }).parseFromString(xml, "application/xml").documentElement;
  } catch {
    return null;
  }

  if (root?.localName !== "feedback") return null;

  const metadata = child(root, "report_metadata");
  const published = child(root, "policy_published");
  const reporter = text(metadata, "org_name");
  const reportId = text(metadata, "report_id");
  const begins = wholeNumber(text(metadata, "date_range", "begin"));
  const ends = wholeNumber(text(metadata, "date_range", "end"));
  const domain = text(published, "domain")?.toLowerCase().replace(/\.$/u, "");

  if (
    !reporter ||
    !reportId ||
    begins === null ||
    ends === null ||
    !domain ||
    reporter.length > 200 ||
    reportId.length > 200
  ) {
    return null;
  }

  // Every record, for the totals; intake keeps the sources that matter.
  const sources = children(root, "record").flatMap((record) => {
    const row = child(record, "row");
    const ip = text(row, "source_ip");
    const messages = wholeNumber(text(row, "count"));

    if (!ip || ip.length > 64 || messages === null) return [];

    const dkim = pass(text(row, "policy_evaluated", "dkim"));
    const spf = pass(text(row, "policy_evaluated", "spf"));

    return [
      {
        ip,
        messages,
        // Aligned DKIM or SPF passed: what DMARC passes on.
        passed: dkim || spf,
        dkim,
        spf,
        disposition:
          short(text(row, "policy_evaluated", "disposition"), 40) ?? "none",
        headerFrom:
          short(
            text(record, "identifiers", "header_from"),
            253
          )?.toLowerCase() ?? domain,
      },
    ];
  });

  return {
    reporter,
    reportId,
    beginsAt: begins * 1000,
    endsAt: ends * 1000,
    domain,
    policy: short(text(published, "p"), 40) ?? "none",
    sources,
  };
}
