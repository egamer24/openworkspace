import { getTableColumns, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

/** One statement of a D1 batch. */
export type BatchStatement = BatchItem<"sqlite">;

/** What `db.batch` takes: at least one statement. */
export type BatchStatements = [BatchStatement, ...BatchStatement[]];

/**
 * Values one statement may bind: D1's limit, which a Durable Object's
 * SQLite shares.
 */
const BOUND_VALUES_PER_STATEMENT = 100;

/** `statements` as a batch, or null when there is nothing to run. */
export function nonEmptyBatch(statements: readonly BatchStatement[]) {
  const [first, ...rest] = statements;

  const batch: BatchStatements | null = first ? [first, ...rest] : null;

  return batch;
}

function slices<T>(items: readonly T[], size: number) {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) =>
    items.slice(index * size, (index + 1) * size)
  );
}

/**
 * `column IN values` for a list of any length: the values bind as one JSON
 * array that `json_each` reads, so the statement stays within the bound
 * values limit however many there are.
 */
export function inJsonList(column: SQLWrapper, values: readonly unknown[]) {
  return sql`${column} in (select value from json_each(${JSON.stringify([...new Set(values)])}))`;
}

/**
 * `rows` for a multi-row insert into `table`, in slices that each fit one
 * statement: a row binds at most one value per column. None for no rows.
 */
export function insertRowSlices<T>(table: SQLiteTable, rows: readonly T[]) {
  return slices(
    rows,
    Math.floor(
      BOUND_VALUES_PER_STATEMENT / Object.keys(getTableColumns(table)).length
    )
  );
}
