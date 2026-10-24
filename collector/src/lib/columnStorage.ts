/**
 * Whether a number fits the Postgres column it is written to (#2152 round 1).
 *
 * A value Postgres cannot store fails the whole statement, not the one
 * field: `bz_gsm: 1e40` passed every reading rule, PostgreSQL refused it as
 * out of range for `real`, and the snapshot's valid siblings were lost with
 * it. A spot row with an SNR of 40000 fails `ingest_spot_history_rows` for
 * its whole chunk the same way, and the batcher re-sends that chunk.
 *
 * Each table's numeric columns are declared once as a `ColumnTypes` map,
 * typed so that adding a numeric field to the row type without naming its
 * column is a compile error. The column types come from
 * `supabase/migrations/`.
 */

export type StorageColumn =
  "real" | "double precision" | "smallint" | "integer";

export type StorageProblem =
  /** NaN, or a value that is not a number at all. */
  | "not_a_number"
  /** Past the column's largest magnitude, or past its integer range. */
  | "beyond_column_range"
  /**
   * Non-zero but below the smallest normal `real` (about 1.2e-38): stored
   * with lost precision, or refused by Postgres once it underflows to 0.
   */
  | "below_column_precision"
  | "not_an_integer";

/** The smallest normal `real` (IEEE 754 binary32). */
const REAL_MIN_NORMAL = 1.1754943508222875e-38;

const INTEGER_RANGE: Readonly<
  Record<"smallint" | "integer", readonly [number, number]>
> = {
  smallint: [-32_768, 32_767],
  integer: [-2_147_483_648, 2_147_483_647],
};

/** Why `value` cannot be written to a `column`, or null when it can. */
export function storageProblem(
  value: number,
  column: StorageColumn,
): StorageProblem | null {
  if (Number.isNaN(value)) return "not_a_number";
  if (!Number.isFinite(value)) return "beyond_column_range";
  switch (column) {
    case "double precision":
      return null;
    case "real": {
      // Math.fround rounds to nearest the way Postgres's strtof does, so a
      // value that rounds down to the largest real (about 3.4e38) is still
      // storable and one that rounds up to Infinity is not.
      if (!Number.isFinite(Math.fround(value))) return "beyond_column_range";
      const magnitude = Math.abs(value);
      if (magnitude !== 0 && magnitude < REAL_MIN_NORMAL) {
        return "below_column_precision";
      }
      return null;
    }
    case "smallint":
    case "integer": {
      if (!Number.isInteger(value)) return "not_an_integer";
      const [min, max] = INTEGER_RANGE[column];
      return value < min || value > max ? "beyond_column_range" : null;
    }
  }
}

/** The keys of `T` whose values are numbers (nullable or not). */
export type NumericKeys<T> = {
  [K in keyof T]-?: T[K] extends number | null ? K : never;
}[keyof T];

/** Every numeric column of a row type, with its Postgres type. */
export type ColumnTypes<T> = Readonly<Record<NumericKeys<T>, StorageColumn>>;

/** The numeric fields of `row` its table cannot store, with why. */
export function unstorableFields<T extends object>(
  row: T,
  columns: ColumnTypes<T>,
): Partial<Record<NumericKeys<T>, StorageProblem>> {
  const problems: Partial<Record<NumericKeys<T>, StorageProblem>> = {};
  for (const key of Object.keys(columns) as Array<NumericKeys<T>>) {
    const value: unknown = row[key];
    if (value === null || value === undefined) continue;
    const problem =
      typeof value === "number"
        ? storageProblem(value, columns[key])
        : "not_a_number";
    if (problem !== null) problems[key] = problem;
  }
  return problems;
}
