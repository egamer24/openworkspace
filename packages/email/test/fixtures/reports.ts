import { deflateRawSync } from "node:zlib";

/*
 * Reports as senders mail them: TLS-RPT JSON (RFC 8460) gzipped, and DMARC
 * aggregate XML (RFC 7489) zipped, as Google does, or gzipped, as Microsoft
 * does.
 */

/** The day a report covers by default; stack tests pass a recent one. */
const REPORT_DAY = Date.UTC(2026, 11, 1);

/** A day's start and end, as a report gives its period. */
function period(day: number) {
  return { begin: day, end: day + 24 * 60 * 60 * 1000 - 1000 };
}

const isoSeconds = (ms: number) =>
  new Date(ms).toISOString().replace(".000Z", "Z");

export function tlsReportJson(input: {
  domain: string;
  day?: number;
  reportId?: string;
  passed?: number;
  failed?: number;
}) {
  const { begin, end } = period(input.day ?? REPORT_DAY);

  return JSON.stringify({
    "organization-name": "Google Inc.",
    "date-range": {
      "start-datetime": isoSeconds(begin),
      "end-datetime": isoSeconds(end),
    },
    "contact-info": "smtp-tls-reporting@google.com",
    "report-id": input.reportId ?? "2026-12-01T00:00:00Z_example",
    policies: [
      {
        policy: {
          "policy-type": "sts",
          "policy-string": ["version: STSv1", "mode: enforce"],
          "policy-domain": input.domain,
          "mx-host": ["*.mx.cloudflare.net"],
        },
        summary: {
          "total-successful-session-count": input.passed ?? 120,
          "total-failure-session-count": input.failed ?? 2,
        },
        "failure-details":
          input.failed === 0
            ? []
            : [
                {
                  "result-type": "certificate-expired",
                  "sending-mta-ip": "209.85.220.41",
                  "receiving-mx-hostname": "route1.mx.cloudflare.net",
                  "failed-session-count": input.failed ?? 2,
                },
              ],
      },
    ],
  });
}

export function dmarcReportXml(input: {
  domain: string;
  day?: number;
  reportId?: string;
  namespace?: boolean;
}) {
  const { begin, end } = period(input.day ?? REPORT_DAY);

  return `<?xml version="1.0" encoding="UTF-8" ?>
<feedback${input.namespace ? ' xmlns="urn:ietf:params:xml:ns:dmarc-2.0"' : ""}>
  <report_metadata>
    <org_name>google.com</org_name>
    <email>noreply-dmarc-support@google.com</email>
    <report_id>${input.reportId ?? "1234567890"}</report_id>
    <date_range><begin>${begin / 1000}</begin><end>${end / 1000}</end></date_range>
  </report_metadata>
  <policy_published>
    <domain>${input.domain}</domain>
    <adkim>r</adkim><aspf>r</aspf><p>reject</p><sp>reject</sp><pct>100</pct>
  </policy_published>
  <record>
    <row>
      <source_ip>104.30.0.1</source_ip>
      <count>40</count>
      <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>${input.domain}</header_from></identifiers>
  </record>
  <record>
    <row>
      <source_ip>198.51.100.7</source_ip>
      <count>3</count>
      <policy_evaluated><disposition>reject</disposition><dkim>fail</dkim><spf>fail</spf></policy_evaluated>
    </row>
    <identifiers><header_from>${input.domain}</header_from></identifiers>
  </record>
</feedback>`;
}

function crc32(bytes: Uint8Array) {
  return Bun.hash.crc32(bytes) >>> 0;
}

/** A zip with one file, deflated or stored, as zip tools write it. */
export function zipOf(name: string, text: string, stored = false) {
  const content = new TextEncoder().encode(text);
  const data = stored ? content : new Uint8Array(deflateRawSync(content));
  const nameBytes = new TextEncoder().encode(name);
  const method = stored ? 0 : 8;
  const crc = crc32(content);

  const local = new Uint8Array(30 + nameBytes.length);
  const lv = new DataView(local.buffer);

  lv.setUint32(0, 0x04_03_4b_50, true);
  lv.setUint16(4, 20, true);
  lv.setUint16(8, method, true);
  lv.setUint32(14, crc, true);
  lv.setUint32(18, data.length, true);
  lv.setUint32(22, content.length, true);
  lv.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);

  const central = new Uint8Array(46 + nameBytes.length);
  const cv = new DataView(central.buffer);

  cv.setUint32(0, 0x02_01_4b_50, true);
  cv.setUint16(4, 20, true);
  cv.setUint16(6, 20, true);
  cv.setUint16(10, method, true);
  cv.setUint32(16, crc, true);
  cv.setUint32(20, data.length, true);
  cv.setUint32(24, content.length, true);
  cv.setUint16(28, nameBytes.length, true);
  cv.setUint32(42, 0, true);
  central.set(nameBytes, 46);

  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  const directoryAt = local.length + data.length;

  ev.setUint32(0, 0x06_05_4b_50, true);
  ev.setUint16(8, 1, true);
  ev.setUint16(10, 1, true);
  ev.setUint32(12, central.length, true);
  ev.setUint32(16, directoryAt, true);

  const zip = new Uint8Array(directoryAt + central.length + end.length);

  zip.set(local, 0);
  zip.set(data, local.length);
  zip.set(central, directoryAt);
  zip.set(end, directoryAt + central.length);

  return zip;
}

export function gzipOf(content: string | Uint8Array) {
  return Bun.gzipSync(
    content instanceof Uint8Array
      ? new Uint8Array(content)
      : new TextEncoder().encode(content)
  );
}
