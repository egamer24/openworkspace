import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made: string[] = [];

/** A new directory under the system's temp directory, removed after the test. */
export function temporaryDirectory(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);

  return dir;
}

/** Removes the test's temporary directories (`deployTestStack`'s afterEach runs it). */
export function removeTemporaryDirectories() {
  for (const dir of made.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}
