/**
 * NOAA SWPC solar-cycle files, normalized into the R12 table the MUF maps read
 * (#1472, #1492).
 *
 * Two files, one table, both required:
 *
 * - `observed-solar-cycle-indices.json` carries SILSO's monthly mean (`ssn`)
 *   and 13-month smoothed (`smoothed_ssn`) total sunspot number, v2.0 scale.
 *   A smoothed value needs six months of observations after its month, so the
 *   newest six months read -1, SWPC's mark for a value not yet defined.
 * - `predicted-solar-cycle.json` carries SWPC's predicted smoothed number
 *   (`predicted_ssn`). On 2026-09-14 it began at 2026-03, the month after the
 *   last smoothed month.
 *
 * A month's observed value always wins, and a prediction is read only after
 * the last observed month, so the table runs observed then predicted with no
 * interleaving. SWPC's own-scale columns (`observed_swpc_ssn`,
 * `smoothed_swpc_ssn`), F10.7 and the prediction bands are never read. Values
 * stay on the v2.0 scale; the provider converts to classic R12 when it reads.
 */
import type { AdaptedProduct } from "./adapters";
import { SolarValidationError } from "./normalization";
import {
  isCalendarMonth,
  parseSolarIndexTable,
  solarIndexTableId,
  type SolarIndexMonth,
  type SolarIndexTable,
} from "../propagation/ionosphere/solarIndexTable";

/** First month kept: the start of cycle 23, ahead of any scenario date the app offers. */
export const SOLAR_CYCLE_TABLE_FIRST_MONTH = "1996-01";

/** SWPC writes -1 where a value is not defined. */
const SWPC_UNDEFINED = -1;

interface MonthValues {
  month: string;
  /** One entry per requested field; null where SWPC wrote -1. */
  values: (number | null)[];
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
 * Reads the named numeric fields of every month from the first kept month on,
 * ascending. Rows before the window are checked only for their month. A field
 * that is not a finite, non-negative number or -1 is a change of format, not a
 * quiet month, so it fails the table.
 */
function readMonths(
  value: unknown,
  label: string,
  fields: readonly string[],
): MonthValues[] {
  if (!Array.isArray(value)) {
    throw new SolarValidationError(`${label} response must be an array`);
  }
  const seen = new Set<string>();
  const rows: MonthValues[] = [];
  value.forEach((raw: unknown, index) => {
    if (!isRecord(raw)) {
      throw new SolarValidationError(`${label} row ${index} is not an object`);
    }
    const month = raw["time-tag"];
    if (!isCalendarMonth(month)) {
      throw new SolarValidationError(
        `${label} row ${index} time-tag ${shown(month)} is not a YYYY-MM month`,
      );
    }
    if (seen.has(month)) {
      throw new SolarValidationError(`${label} repeats ${month}`);
    }
    seen.add(month);
    if (month < SOLAR_CYCLE_TABLE_FIRST_MONTH) return;
    const values = fields.map((field) => {
      const reading = raw[field];
      if (reading === SWPC_UNDEFINED) return null;
      if (
        typeof reading !== "number" ||
        !Number.isFinite(reading) ||
        reading < 0
      ) {
        throw new SolarValidationError(
          `${label} ${month} ${field} is ${shown(reading)}, not a sunspot number or -1`,
        );
      }
      return reading;
    });
    rows.push({ month, values });
  });
  return rows.sort((left, right) => (left.month < right.month ? -1 : 1));
}

function monthNumber(month: string): number {
  const [year, calendarMonth] = month.split("-").map(Number);
  return year * 12 + calendarMonth - 1;
}

function monthName(value: number): string {
  const year = Math.floor(value / 12);
  return `${year}-${String(value - year * 12 + 1).padStart(2, "0")}`;
}

/** The instant the month closed: 00:00 UTC on the first of the next month. */
function monthCloseMs(month: string): number {
  const next = monthNumber(month) + 1;
  return Date.UTC(Math.floor(next / 12), next % 12, 1);
}

function gapWarnings(months: readonly SolarIndexMonth[]): string[] {
  const warnings: string[] = [];
  for (let index = 1; index < months.length; index += 1) {
    const from = monthNumber(months[index - 1].month) + 1;
    const to = monthNumber(months[index].month) - 1;
    if (to < from) continue;
    const span =
      from === to
        ? monthName(from)
        : `${monthName(from)} through ${monthName(to)}`;
    warnings.push(
      `SWPC has no smoothed or predicted sunspot number for ${span}.`,
    );
  }
  return warnings;
}

/**
 * `input` is `{ observed, predicted }`, the two parsed SWPC files. `observedAt`
 * is the close of the newest observed month (never later than `now`): that is
 * when the table's newest observation ended, and it keeps a monthly product's
 * age honest between SWPC's monthly issues.
 */
export function adaptSolarCycle(
  input: unknown,
  maxRows: number,
  now = Date.now(),
): AdaptedProduct<SolarIndexTable> {
  if (!isRecord(input)) {
    throw new SolarValidationError(
      "Solar cycle input must hold the observed and predicted files",
    );
  }
  const observed = readMonths(input.observed, "Observed solar cycle", [
    "smoothed_ssn",
    "ssn",
  ]);
  const predicted = readMonths(input.predicted, "Predicted solar cycle", [
    "predicted_ssn",
  ]);

  const observedRows = observed.flatMap(
    ({ month, values: [smoothed] }): SolarIndexMonth[] =>
      smoothed === null
        ? []
        : [{ month, smoothedV2: smoothed, kind: "observed" }],
  );
  if (observedRows.length === 0) {
    throw new SolarValidationError(
      `Observed solar cycle has no smoothed sunspot number since ${SOLAR_CYCLE_TABLE_FIRST_MONTH}`,
      "empty",
    );
  }
  const lastObserved = observedRows[observedRows.length - 1].month;

  const means = observed.filter(({ values: [, mean] }) => mean !== null);
  if (means.length === 0) {
    throw new SolarValidationError(
      `Observed solar cycle has no monthly mean since ${SOLAR_CYCLE_TABLE_FIRST_MONTH}`,
      "empty",
    );
  }
  const asOf = means[means.length - 1].month;

  const predictedRows = predicted.flatMap(
    ({ month, values: [value] }): SolarIndexMonth[] =>
      value === null || month <= lastObserved
        ? []
        : [{ month, smoothedV2: value, kind: "predicted" }],
  );
  if (predictedRows.length === 0) {
    throw new SolarValidationError(
      `Predicted solar cycle has no month after ${lastObserved}`,
      "empty",
    );
  }

  const months = [...observedRows, ...predictedRows].slice(
    -Math.max(1, maxRows),
  );
  const parsed = parseSolarIndexTable({
    id: solarIndexTableId(asOf, months),
    asOf,
    months,
  });
  if (!parsed.known) throw new SolarValidationError(parsed.reason);

  const warnings = gapWarnings(parsed.value.months);
  return {
    data: parsed.value,
    observedAt: new Date(Math.min(monthCloseMs(asOf), now)).toISOString(),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
