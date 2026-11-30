import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { z } from "zod";

import { required } from "../../shared/invariant.ts";
import { env, hooks, useFreshWorkspace, worker } from "../../testing/client.ts";

useFreshWorkspace();

/**
 * A module's files go into a snapshot and come back from `import backup` as
 * streams, checked against their sha256 both ways: the files module of
 * hooks.ts keeps them in MEDIA, as a Drive would.
 */

const origin = "http://example.test";
let cookie = "";

/** Larger than mail's 8 MiB file parts: one object, one request. */
const big = new Uint8Array(12 * 1024 * 1024);

for (let offset = 0; offset < big.length; offset += 65_536) {
  crypto.getRandomValues(big.subarray(offset, offset + 65_536));
}

const sha256 = (bytes: Uint8Array) =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const bigSha = sha256(big);

const restoreAnswer = z.object({
  status: z.enum(["restored", "exists", "skipped"]),
});

/** One line and its object to the files module's restore, as `import backup` sends them. */
function restoreFile(key: string, object: string, bytes: Uint8Array) {
  const line = new TextEncoder().encode(`${JSON.stringify({ key, object })}\n`);
  const body = new Uint8Array(line.length + bytes.length);
  body.set(line);
  body.set(bytes, line.length);

  return worker.fetch(
    new Request(`${origin}/api/admin/backups/restore/files?folder=files`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/octet-stream" },
      body,
    })
  );
}

beforeAll(async () => {
  const bootstrap = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Admin", email: "admin@example.test" }),
    })
  );

  expect(bootstrap.status).toBe(200);
  cookie = required(
    bootstrap.headers.get("set-cookie")?.split(";", 1)[0],
    "bootstrap sets a session cookie"
  );
  await hooks.call("backups.filesModule", true);
});

afterAll(() => hooks.call("backups.filesModule", false));

describe("a module's large file", () => {
  it("is backed up and restored as a stream, and a wrong sha256 is refused", async () => {
    await env.MEDIA.put("test-files/big.bin", big, {
      customMetadata: { sha256: bigSha },
    });
    // A file whose recorded hash is wrong: R2 refuses to store it.
    await env.MEDIA.put("test-files/wrong.bin", new Uint8Array([1, 2, 3]), {
      customMetadata: { sha256: "0".repeat(64) },
    });

    await hooks.scheduled({ scheduledTime: Date.now() });

    const status = z
      .object({
        latest: z.object({
          id: z.string(),
          status: z.string(),
          errors: z.array(z.string()),
        }),
      })
      .parse(
        await (
          await worker.fetch(
            new Request(`${origin}/api/admin/backups`, { headers: { cookie } })
          )
        ).json()
      );

    expect(status.latest.status).toBe("partial");
    expect(status.latest.errors).toEqual([
      expect.stringContaining("test-files/wrong.bin"),
    ]);

    const objects = await env.BACKUP_STORAGE.list({
      prefix: "backups/objects/",
    });

    expect(objects.objects.map(({ key, size }) => ({ key, size }))).toEqual([
      { key: `backups/objects/${bigSha}.bin`, size: big.length },
    ]);

    const lines = required(
      await env.BACKUP_STORAGE.get(
        `backups/${status.latest.id}/files/files/000000.jsonl`
      ),
      "the module's lines"
    );

    expect(await lines.text()).toBe(
      `${JSON.stringify({ key: "test-files/big.bin", object: `${bigSha}.bin` })}\n`
    );

    const stored = required(
      await env.BACKUP_STORAGE.get(`backups/objects/${bigSha}.bin`),
      "the stored object"
    );

    const bytes = await stored.bytes();
    expect(sha256(bytes)).toBe(bigSha);

    // A damaged copy: the module gets a stream that fails before it ends.
    await env.MEDIA.delete("test-files/big.bin");
    const damaged = bytes.slice();
    damaged[damaged.length - 1] = (damaged.at(-1) ?? 0) ^ 1;

    const refused = await restoreFile(
      "test-files/big.bin",
      `${bigSha}.bin`,
      damaged
    );

    expect(refused.status).toBe(422);
    await refused.json();
    expect(await env.MEDIA.head("test-files/big.bin")).toBeNull();

    const restored = await restoreFile(
      "test-files/big.bin",
      `${bigSha}.bin`,
      bytes
    );

    expect(restoreAnswer.parse(await restored.json())).toEqual({
      status: "restored",
    });

    const file = required(
      await env.MEDIA.get("test-files/big.bin"),
      "the restored file"
    );

    expect(sha256(await file.bytes())).toBe(bigSha);

    // Again: the module answers without reading the object.
    const again = await restoreFile(
      "test-files/big.bin",
      `${bigSha}.bin`,
      bytes
    );

    expect(restoreAnswer.parse(await again.json())).toEqual({
      status: "exists",
    });
  });
});
