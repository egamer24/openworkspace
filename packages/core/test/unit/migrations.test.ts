import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { splitSqliteStatements } from "@alchemy.run/sql/SqlFile";
import * as BunServices from "@effect/platform-bun/BunServices";
import * as Effect from "effect/Effect";

import {
  applyMigrationHistories,
  migrationHistories,
} from "../../alchemy/migrations.ts";

/*
 * Updating a workspace whose database already has migrations applied: the
 * D1 flow `Cloudflare.D1.Database` runs (Alchemy's bookkeeping, run over
 * SQLite here as it is over D1's query API).
 */

let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

/** A migrations directory with these files, and drizzle-kit's `meta/` beside them. */
function migrationsDir(name: string, files: Record<string, string>) {
  root ??= mkdtempSync(join(tmpdir(), "openworkspace-migrations-"));
  const dir = join(root, name);
  mkdirSync(join(dir, "meta"), { recursive: true });
  writeFileSync(join(dir, "meta", "_journal.json"), "{}");

  for (const [file, sql] of Object.entries(files)) {
    writeFileSync(join(dir, file), sql);
  }

  return dir;
}

/** D1's query surface over SQLite: each statement's rows. */
function executor(db: Database) {
  return (sql: string) =>
    Effect.sync(() => ({
      result: splitSqliteStatements(sql).map((statement) => ({
        results: db.query(statement).all(),
      })),
    }));
}

function deploy(
  db: Database,
  core: string,
  modules: { name: string; migrations?: string }[]
) {
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* applyMigrationHistories(
        executor(db),
        yield* migrationHistories(core, modules)
      );
    }).pipe(Effect.provide(BunServices.layer))
  );
}

function names(db: Database, table: string) {
  return db
    .query<{ name: string }, []>(`SELECT name FROM "${table}" ORDER BY id`)
    .all()
    .map((row) => row.name);
}

describe("a workspace's D1 migrations", () => {
  it("apply a newer core migration, a module's newer one, and a module added before it", async () => {
    const db = new Database(":memory:");
    const coreV1 = { "0000_core.sql": "CREATE TABLE users (id TEXT);" };
    const emailV1 = { "0000_email.sql": "CREATE TABLE mail (id TEXT);" };

    await deploy(db, migrationsDir("core-v1", coreV1), [
      { name: "email", migrations: migrationsDir("email-v1", emailV1) },
    ]);

    await deploy(
      db,
      migrationsDir("core-v2", {
        ...coreV1,
        "0001_core.sql": "ALTER TABLE users ADD COLUMN name TEXT;",
      }),
      [
        {
          name: "email",
          migrations: migrationsDir("email-v2", {
            ...emailV1,
            "0001_email.sql": "ALTER TABLE mail ADD COLUMN subject TEXT;",
          }),
        },
        // Sorts before email.
        {
          name: "calendar",
          migrations: migrationsDir("calendar", {
            "0000_calendar.sql": "CREATE TABLE events (id TEXT);",
          }),
        },
        { name: "probe" },
      ]
    );

    expect(names(db, "__alchemy_migrations")).toEqual([
      "core/0000_core.sql",
      "core/0001_core.sql",
    ]);

    expect(names(db, "__alchemy_migrations_email")).toEqual([
      "0000_email.sql",
      "0001_email.sql",
    ]);

    expect(names(db, "__alchemy_migrations_calendar")).toEqual([
      "0000_calendar.sql",
    ]);

    expect(
      db
        .query<{ name: string }, []>(
          "SELECT name FROM pragma_table_info('users') UNION ALL SELECT name FROM pragma_table_info('mail') UNION ALL SELECT name FROM pragma_table_info('events')"
        )
        .all()
        .map((row) => row.name)
    ).toEqual(["id", "name", "id", "subject", "id"]);
  });
});
