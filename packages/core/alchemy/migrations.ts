import * as Cloudflare from "@alchemy.run/cloudflare";
// Not exported from the package's index: the D1 migration flow
// `Cloudflare.D1.Database` runs, reused here for more than one history.
import { makeD1MigrationExecutor } from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import type { D1SqlExecutor } from "@alchemy.run/cloudflare/D1/ApplyMigrations";
import {
  localD1GatewayRuntime,
  withLocalD1Executor,
} from "@alchemy.run/cloudflare/D1/LocalD1Gateway";
import { isLocalId } from "@alchemy.run/cloudflare/LocalRuntime";
import {
  ALCHEMY_DEFAULT_TABLE,
  applyAlchemyFormat,
  readFlatRecords,
} from "@alchemy.run/sql/Migrations";
import { readSqlFile, splitSqliteStatements } from "@alchemy.run/sql/SqlFile";
import * as d1 from "@distilled.cloud/cloudflare/d1";
import { Action } from "alchemy";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/**
 * One owner's migrations, a linear history of their own: core's, or one
 * module's. Modules depend only on core, so each module's history runs
 * after core's, and in any order among the modules.
 */
export type MigrationHistory = {
  /** The bookkeeping table: `__alchemy_migrations`, or `__alchemy_migrations_<module>`. */
  table: string;
  /** The `.sql` files directly in it, in name order. */
  dir: string;
  /**
   * Prefix of the names recorded: `core/` for core's, the names they were
   * applied under when every history shared one table.
   */
  prefix: string;
  /** Each file's hash by recorded name: a change runs the migrations again. */
  hashes: Record<string, string>;
};

export type WorkspaceMigrationsInput = {
  databaseId: string;
  histories: MigrationHistory[];
  /** SQL files run after the migrations, by path, with their hashes. */
  seed: Record<string, string>;
  /**
   * New on every local run, so a local database whose data was deleted
   * while the stack's state was kept is migrated and seeded again; both
   * skip what's already there.
   */
  run?: string;
};

/** A module name that is safe in its table's name: lowercase letters, digits, `_` and `-`. */
const MODULE_NAME = /^[a-z][\d_a-z-]*$/u;

/** A history's files as Alchemy's migration records, named as recorded. */
const historyRecords = (history: Pick<MigrationHistory, "dir" | "prefix">) =>
  readFlatRecords(history.dir).pipe(
    Effect.map((records) =>
      records
        // Only the files directly in it: drizzle-kit's `meta/` is not a migration.
        .filter((record) => !record.name.includes("/"))
        .map((record) => ({
          ...record,
          name: `${history.prefix}${record.name}`,
        }))
    )
  );

/** Core's history, then each module's that has migrations. */
export const migrationHistories = (
  coreDir: string,
  modules: { name: string; migrations?: string }[]
) =>
  Effect.forEach(
    [
      { table: ALCHEMY_DEFAULT_TABLE, dir: coreDir, prefix: "core/" },
      ...modules.flatMap((module) => {
        if (!module.migrations) return [];

        if (!MODULE_NAME.test(module.name)) {
          throw new Error(
            `Module name ${module.name} is not lowercase letters, digits, _ and -, starting with a letter`
          );
        }

        return [
          {
            table: `${ALCHEMY_DEFAULT_TABLE}_${module.name}`,
            dir: module.migrations,
            prefix: "",
          },
        ];
      }),
    ],
    (history) =>
      Effect.map(
        historyRecords(history),
        (records) =>
          ({
            ...history,
            hashes: Object.fromEntries(
              records.map((record) => [record.name, record.hash])
            ),
          }) satisfies MigrationHistory
      )
  ).pipe(Effect.orDie);

/** The seed files' hashes by path. */
export const seedHashes = (files: string[]) =>
  Effect.map(
    Effect.forEach(files, (file) => readSqlFile("/", file)),
    (read) => Object.fromEntries(read.map((file) => [file.id, file.hash]))
  ).pipe(Effect.orDie);

/**
 * Runs `use` with a raw SQL executor on the database, the way
 * `Cloudflare.D1.Database` reaches it: a `dev:` id (`alchemy dev`, the
 * local stacks) through a gateway into the local simulator's storage, any
 * other through Cloudflare's D1 query API.
 */
const withExecutor = <A, E, R>(
  databaseId: string,
  use: (executor: D1SqlExecutor) => Effect.Effect<A, E, R>
) =>
  isLocalId(databaseId)
    ? withLocalD1Executor(databaseId, use).pipe(
        Effect.provide(localD1GatewayRuntime)
      )
    : Effect.gen(function* () {
        const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
        const query = yield* d1.queryDatabase;

        return yield* use((sql) => query({ accountId, databaseId, sql }));
      });

/**
 * Applies the histories in order, each with its own bookkeeping table and
 * checked the way `Cloudflare.D1.Database`'s `migrations` are: an edited or
 * deleted applied file, or a new one that sorts before an applied one of
 * the same history, fails the deploy.
 */
export const applyMigrationHistories = (
  raw: D1SqlExecutor,
  histories: Pick<MigrationHistory, "table" | "dir" | "prefix">[]
) =>
  Effect.forEach(
    histories,
    (history) =>
      Effect.flatMap(historyRecords(history), (records) =>
        applyAlchemyFormat({
          executor: makeD1MigrationExecutor(raw),
          table: history.table,
          records,
        })
      ),
    { discard: true }
  );

/** D1 refuses a query over 100 KB: a seed file's statements, in queries below that. */
const MAX_SEED_QUERY_LENGTH = 90_000;

/** A seed file as queries D1 takes, each of whole statements. */
function seedQueries(sql: string) {
  const queries: string[] = [];
  let query = "";

  for (const statement of splitSqliteStatements(sql)) {
    if (query && query.length + statement.length > MAX_SEED_QUERY_LENGTH) {
      queries.push(query);
      query = "";
    }

    query += `${statement};\n`;
  }

  if (query) queries.push(query);

  return queries;
}

/** Core's migrations, then each module's, then the seed files. */
const applyWorkspaceMigrations = (input: WorkspaceMigrationsInput) =>
  withExecutor(input.databaseId, (raw) =>
    Effect.gen(function* () {
      yield* applyMigrationHistories(raw, input.histories);

      // The seed's statements are written to run again: every run imports
      // them all.
      for (const path of Object.keys(input.seed)) {
        for (const sql of seedQueries((yield* readSqlFile("/", path)).sql)) {
          yield* raw(sql);
        }
      }
    })
  );

/**
 * The workspace's D1 migrations and seed, run once the database exists and
 * again whenever a file changes. `context` is the stack's: the local
 * gateway and the D1 query API need its platform services and Cloudflare
 * credentials, which an Action's body is not given.
 */
export const WorkspaceMigrations = (context: Context.Context<never>) =>
  Action("OpenWorkspace.Migrations", (input: WorkspaceMigrationsInput) =>
    // SAFETY: the stack's context provides what the local gateway and the
    // D1 query API need (platform services, Alchemy's context, Cloudflare
    // credentials); its type can't say so.
    (applyWorkspaceMigrations(input) as Effect.Effect<void, unknown>).pipe(
      Effect.provideContext(context),
      Effect.as(input.databaseId)
    )
  );
