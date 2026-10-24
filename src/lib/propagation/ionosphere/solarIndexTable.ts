/**
 * The monthly solar-index table the CCIR maps read R12 from (#1472, #1492).
 *
 * One row per calendar month: SILSO's 13-month smoothed total sunspot number
 * where it is published, SWPC's predicted smoothed number after that. Values
 * stay on the SILSO version 2.0 scale. The provider divides by 1.43 when it
 * reads a month, and says so, as it does for the bundled climatology.
 *
 * This module is a leaf with type-only imports. A hook that holds a table must
 * not pull the ionosphere provider into its chunk (#1485), and the edge
 * function that builds the table must not bundle it either.
 *
 * The id is a hash of the rows. Two copies of one table (network, edge cache,
 * IndexedDB) key the same readings, and one changed row changes every key.
 */
import type { Known } from "./types";
import type { Known as ContractKnown } from "../contracts/validation";

/**
 * SILSO version 2.0 sunspot numbers are about 1.43 times the classic series the
 * CCIR maps were fitted against. R12 in P.533 means the classic series, so a
 * table month or the bundled climatology is divided by this before use. The
 * factor is applied explicitly, once, by the provider, and reported; it is
 * never folded into a table.
 */
export const SILSO_V2_TO_CLASSIC = 1.43;

export type SolarIndexMonthKind = "observed" | "predicted";

export interface SolarIndexMonth {
  /** Calendar month in UTC, `YYYY-MM`. */
  readonly month: string;
  /** 13-month smoothed total sunspot number, SILSO v2.0 scale (not classic R12). */
  readonly smoothedV2: number;
  /** `observed`: SILSO's published smoothed value. `predicted`: SWPC's prediction. */
  readonly kind: SolarIndexMonthKind;
}

export interface SolarIndexTable {
  /** `swpc-cycle:<asOf>:<first>..<last>:<FNV-1a 64 of the rows, hex>`. */
  readonly id: string;
  /**
   * Newest month with an observed monthly mean, `YYYY-MM`. The smoothed series
   * ends about six months before it.
   */
  readonly asOf: string;
  /**
   * Ascending, one row per month, every observed row before every predicted
   * row. A month SWPC does not cover is absent rather than invented.
   */
  readonly months: readonly SolarIndexMonth[];
}

/**
 * An R12 read from a table rather than named: the ionosphere provider selects
 * the month or months for each instant and says which (`SolarIndexState.basis`).
 */
export interface AsOfSolarIndex {
  readonly state: "as_of";
  readonly table: SolarIndexTable;
}

/**
 * The solar index a field or circuit is asked with: a number as issued, unknown
 * with a reason (the provider substitutes its bundled climatology), or a table.
 * A superset of the contracts `Known<number>`, so a caller that names a number
 * type-checks unchanged.
 */
export type R12Input = ContractKnown<number> | AsOfSolarIndex;

/** SILSO's highest smoothed v2.0 value on record is about 285 (1958). */
export const SOLAR_INDEX_MAX_SMOOTHED_V2 = 500;

/** 1749 to 2080 in months; bounds the work on an untrusted cached copy. */
export const SOLAR_INDEX_TABLE_MAX_MONTHS = 4_000;

const CALENDAR_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

export function isCalendarMonth(value: unknown): value is string {
  return typeof value === "string" && CALENDAR_MONTH.test(value);
}

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;

/**
 * FNV-1a, 64-bit, over the text's code units. The canonical row text is ASCII
 * (digits, `-`, `.`, `,`, newlines and the two kind names), so this equals
 * FNV-1a over its UTF-8 bytes.
 */
export function fnv1a64Hex(text: string): string {
  let hash = FNV_OFFSET_BASIS_64;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= BigInt(text.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * FNV_PRIME_64);
  }
  return hash.toString(16).padStart(16, "0");
}

export function solarIndexTableId(
  asOf: string,
  months: readonly SolarIndexMonth[],
): string {
  const first = months.length > 0 ? months[0].month : "";
  const last = months.length > 0 ? months[months.length - 1].month : "";
  const rows = months
    .map((row) => `${row.month},${row.kind},${String(row.smoothedV2)}`)
    .join("\n");
  return `swpc-cycle:${asOf}:${first}..${last}:${fnv1a64Hex(rows)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shown(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  return value === null ? "null" : typeof value;
}

/**
 * Validates a table from any source (the wire, IndexedDB, a test) and returns
 * a frozen copy holding only the table's own fields. The id is recomputed from
 * the rows and must match, so a table cannot key readings it does not hold.
 */
export function parseSolarIndexTable(value: unknown): Known<SolarIndexTable> {
  const refuse = (reason: string): Known<SolarIndexTable> => ({
    known: false,
    reason: `solar-index table ${reason}`,
  });
  if (!isRecord(value)) return refuse("is not an object");
  const { id, asOf, months } = value;
  if (typeof id !== "string") return refuse("has no string id");
  if (!isCalendarMonth(asOf)) {
    return refuse(`asOf ${shown(asOf)} is not a YYYY-MM month`);
  }
  if (!Array.isArray(months) || months.length === 0) {
    return refuse("has no months");
  }
  if (months.length > SOLAR_INDEX_TABLE_MAX_MONTHS) {
    return refuse(
      `has ${months.length} months, more than ${SOLAR_INDEX_TABLE_MAX_MONTHS}`,
    );
  }

  const rows: SolarIndexMonth[] = [];
  let lastObserved: string | null = null;
  let predictedSeen = false;
  for (let index = 0; index < months.length; index += 1) {
    const row: unknown = months[index];
    if (!isRecord(row)) return refuse(`row ${index} is not an object`);
    const { month, smoothedV2, kind } = row;
    if (!isCalendarMonth(month)) {
      return refuse(
        `row ${index} month ${shown(month)} is not a YYYY-MM month`,
      );
    }
    const previous = rows.length > 0 ? rows[rows.length - 1].month : null;
    if (previous !== null && month <= previous) {
      return refuse(`row ${index} month ${month} does not follow ${previous}`);
    }
    if (
      typeof smoothedV2 !== "number" ||
      !Number.isFinite(smoothedV2) ||
      smoothedV2 < 0 ||
      smoothedV2 > SOLAR_INDEX_MAX_SMOOTHED_V2
    ) {
      return refuse(
        `${month} value ${shown(smoothedV2)} is outside 0..${SOLAR_INDEX_MAX_SMOOTHED_V2}`,
      );
    }
    if (kind !== "observed" && kind !== "predicted") {
      return refuse(
        `${month} kind ${shown(kind)} is neither observed nor predicted`,
      );
    }
    if (kind === "observed") {
      if (predictedSeen) {
        return refuse(`${month} is observed after a predicted month`);
      }
      lastObserved = month;
    } else {
      predictedSeen = true;
    }
    // -0 passes the range check, but the id hashes `String(-0)`, which is "0":
    // stored as +0, the row holds the value its id names (#1105).
    rows.push(
      Object.freeze({
        month,
        smoothedV2: smoothedV2 === 0 ? 0 : smoothedV2,
        kind,
      }),
    );
  }

  if (lastObserved !== null && asOf < lastObserved) {
    return refuse(
      `asOf ${asOf} is before its last observed month ${lastObserved}`,
    );
  }
  const expected = solarIndexTableId(asOf, rows);
  if (id !== expected) {
    return refuse(
      `id ${JSON.stringify(id)} does not match its rows (${expected})`,
    );
  }
  return {
    known: true,
    value: Object.freeze({ id, asOf, months: Object.freeze(rows) }),
  };
}
