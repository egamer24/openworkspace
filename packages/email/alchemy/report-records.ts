/*
 * The records that ask other mail servers for reports on a domain: TLS
 * reporting (`_smtp._tls`) and DMARC (`_dmarc`). Reports come to addresses
 * on the domain the Worker reads them at (worker/reports/intake.ts); the
 * deployer can add one of theirs. Written into the domain's own record if
 * it has one (core's `TagRecord`), its other tags kept.
 */

export type DmarcPolicy = "none" | "quarantine" | "reject";

/**
 * A report destination as `rua` takes it: an address (`mailto:` or not),
 * or for TLS reports an `https:` URL; DMARC has only `mailto:`. Anything
 * else, or what would split the record (`,` `;` `"` `\\` spaces), stops the
 * deploy.
 */
function reportUri(destination: string, https: boolean) {
  const address = destination.replace(/^mailto:/iu, "");

  if (/^[^\s@,;:/"\\]+@[^\s@,;:/"\\]+$/u.test(address)) {
    return `mailto:${address}`;
  }

  if (https && /^https:\/\/[^\s,;"\\]+$/iu.test(destination)) {
    return `https://${destination.slice("https://".length)}`;
  }

  throw new Error(
    `Reports go to an address${https ? " or an https: URL" : ""}, not ${destination}`
  );
}

/** Where a domain's reports of a kind go: the workspace's address, then `extra`. */
export function reportUris(
  local: "tls-reports" | "dmarc-reports",
  domain: string,
  extra: string | undefined
) {
  return [
    `mailto:${local}@${domain}`,
    ...(extra ? [reportUri(extra, local === "tls-reports")] : []),
  ];
}
