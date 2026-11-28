import {
  appendFileSync,
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

import { z } from "zod";

import { parseCsv, toCsv } from "../csv.ts";

const header = "name,email,invitation_url,expires_at\n";

const pendingSchema = z.object({
  origin: z.string(),
  name: z.string(),
  email: z.string(),
  pid: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
});

/** Keep the one in-flight invitation identifiable if the CLI stops after the server creates it. */
export function invitationFile(path: string, origin: string) {
  const marker = `${path}.pending`;

  if (!existsSync(path)) {
    writeFileSync(path, header, { flag: "wx", mode: 0o600 });
  }

  const contents = readFileSync(path, "utf-8");

  if (!contents.startsWith(header) || !contents.endsWith("\n")) {
    throw new Error(`Invalid invitation CSV: ${path}`);
  }

  chmodSync(path, 0o600);

  return {
    pending() {
      if (!existsSync(marker)) return undefined;

      const pending = pendingSchema.parse(
        JSON.parse(readFileSync(marker, "utf-8"))
      );

      if (pending.pid !== process.pid) {
        try {
          // Signal 0 only checks that the CLI recording this invitation is still running.
          process.kill(pending.pid, 0);
          throw new Error(`Another import is writing ${path}.`);
        } catch (error) {
          if (
            !(
              error instanceof Error &&
              "code" in error &&
              error.code === "ESRCH"
            )
          ) {
            throw error;
          }
        }
      }

      if (pending.origin !== origin) {
        throw new Error(
          `Finish the pending import for ${pending.origin} or choose a different --invites file.`
        );
      }

      // The process can also stop after appending the row but before clearing the marker.
      const saved = parseCsv(
        Buffer.from(contents).subarray(pending.offset).toString()
      ).some((row) => row[1] === pending.email && row[2]);

      if (!saved) return pending;
      unlinkSync(marker);

      return undefined;
    },
    begin(name: string, email: string) {
      writeFileSync(
        marker,
        JSON.stringify({
          origin,
          name,
          email,
          pid: process.pid,
          offset: statSync(path).size,
        }),
        { flag: "wx", mode: 0o600 }
      );
    },
    finish(
      name: string,
      email: string,
      link: { url: string; expiresAt: string }
    ) {
      appendFileSync(path, toCsv([[name, email, link.url, link.expiresAt]]));
      unlinkSync(marker);
    },
    clear() {
      unlinkSync(marker);
    },
  };
}
