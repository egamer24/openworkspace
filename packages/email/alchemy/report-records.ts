import * as Effect from "effect/Effect";
import { z } from "zod";

/*
 * The records that ask other mail servers for reports on a domain: TLS-RPT
 * (`_smtp._tls`) and DMARC (`_dmarc`). Reports come to addresses on the
 * domain the Worker reads them at (worker/reports/intake.ts); an extra
 * destination of the deployer's can be added.
 */

/** A report destination as `rua` takes it: an address, or an `https:` URL. */
function reportUri(destination: string) {
  return destination.startsWith("https://")
    ? destination
    : `mailto:${destination}`;
}

/** Where a domain's reports of a kind go: the workspace's address first, then `extra`. */
function reportUris(local: string, domain: string, extra: string | undefined) {
  return [
    `mailto:${local}@${domain}`,
    ...(extra ? [reportUri(extra)] : []),
  ].join(",");
}

export function tlsReportRecord(domain: string, extra?: string) {
  return `v=TLSRPTv1; rua=${reportUris("tls-reports", domain, extra)}`;
}

export type DmarcPolicy = "none" | "quarantine" | "reject";

export function dmarcRecord(
  domain: string,
  policy: DmarcPolicy,
  extra?: string
) {
  return `v=DMARC1; p=${policy}; rua=${reportUris("dmarc-reports", domain, extra)}`;
}

const dnsAnswer = z.object({
  Answer: z.array(z.object({ type: z.number(), data: z.string() })).optional(),
});

/** TXT type in DNS answers. */
const TXT = 16;

/**
 * Fails the deploy when `name` already has a `version` record the
 * workspace didn't write (one without its own report address): two make
 * receivers ignore both, so the deployer removes theirs first. Read over
 * public DNS (Cloudflare's resolver), as receivers would read it.
 */
export function refuseForeignRecord(input: {
  name: string;
  version: string;
  ours: string;
  option: string;
}) {
  return Effect.gen(function* () {
    const answer = yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch(
          `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(input.name)}&type=TXT`,
          { headers: { accept: "application/dns-json" } }
        );

        if (!response.ok) throw new Error(`DNS answered ${response.status}`);

        return dnsAnswer.parse(await response.json());
      },
      catch: (error) =>
        new Error(
          `Could not read ${input.name} to check it before ${input.option}: ${error instanceof Error ? error.message : String(error)}`
        ),
    });

    const foreign = (answer.Answer ?? [])
      .filter((record) => record.type === TXT)
      // A TXT value comes quoted, long ones in several quoted parts.
      .map((record) =>
        record.data.replaceAll(/"\s*"/gu, "").replaceAll('"', "")
      )
      .filter(
        (value) =>
          value.startsWith(input.version) && !value.includes(input.ours)
      );

    if (foreign.length) {
      return yield* Effect.fail(
        new Error(
          `${input.name} already has a record: ${foreign.join(" | ")}. ` +
            `${input.option} writes its own, and receivers ignore a name with two. ` +
            `Remove it from the zone, or leave ${input.option} off.`
        )
      );
    }
  });
}
