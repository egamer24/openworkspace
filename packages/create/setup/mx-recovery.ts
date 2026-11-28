import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { projectAlchemy } from "./alchemy.ts";
import { cloudflareApi, mxSchema } from "./cloudflare-api.ts";
import type { CloudflareApi } from "./cloudflare-api.ts";
import { normalizeDomain } from "./domains.ts";
import type { MxRecord, Zone } from "./domains.ts";

const file = "previous-mx.json";

const snapshotSchema = z.object({
  accountId: z.string(),
  profile: z.string(),
  zones: z.array(
    z.object({
      zone: z.object({ id: z.string(), name: z.string() }),
      records: z.array(mxSchema),
    })
  ),
});

export function saveMx(
  directory: string,
  accountId: string,
  profile: string,
  zones: { zone: Zone; records: MxRecord[] }[]
) {
  writeFileSync(
    join(directory, file),
    JSON.stringify(
      {
        accountId,
        profile,
        zones: zones.filter(({ records }) => records.length),
      },
      null,
      2
    ),
    { mode: 0o600, flag: "wx" }
  );
}

export function readMx(directory: string) {
  return snapshotSchema.parse(
    JSON.parse(readFileSync(join(directory, file), "utf-8"))
  );
}

export async function restoreMx(
  api: CloudflareApi,
  zones: z.infer<typeof snapshotSchema>["zones"]
) {
  for (const { zone, records } of zones) {
    // A partially completed install can leave some zones or records untouched.
    // Restoring only missing targets also makes retrying the command safe.
    // oxlint-disable-next-line no-await-in-loop -- check each zone immediately before updating its DNS
    const existing = (await api.mxRecords(zone.id)).filter(
      (r) => normalizeDomain(r.name) === normalizeDomain(zone.name)
    );

    const key = (r: MxRecord) => `${r.priority} ${normalizeDomain(r.content)}`;
    const current = new Set(existing.map(key));
    const missing = records.filter((r) => !current.has(key(r)));

    if (!missing.length) continue;
    const saved = new Set(records.map(key));

    if (existing.some((r) => !saved.has(key(r)))) {
      throw new Error(
        `Review the current MX records for ${zone.name} before restoring the previous provider. Saved records: ${file}`
      );
    }

    // oxlint-disable-next-line no-await-in-loop -- stop at the first zone that cannot be restored
    await api.addMx(zone.id, missing);
  }
}

export async function main(args: string[]) {
  const usage =
    "Run bunx @open-workspace/create restore-mx from the generated project directory.";

  if (args.length) {
    console.log(usage);

    return args.length === 1 && args[0] === "--help" ? 0 : 2;
  }

  try {
    const snapshot = readMx(process.cwd());

    const credentials = await projectAlchemy(process.cwd(), {
      profile: snapshot.profile,
      interactive: false,
    }).credentials();

    if (credentials.status !== "ok") throw new Error(credentials.message);

    if (credentials.accountId !== snapshot.accountId) {
      throw new Error("Sign in to the Cloudflare account used during setup.");
    }

    await restoreMx(cloudflareApi(credentials.auth), snapshot.zones);
    console.log("Previous MX records restored.");

    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));

    return 1;
  }
}
