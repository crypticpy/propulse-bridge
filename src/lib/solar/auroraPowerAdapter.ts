/**
 * #2854 (click-to-inspect data; docs/designs/sun-3d/DESIGN.md §H, §J7): NOAA
 * SWPC's OVATION hemispheric power as `/api/solar/aurora-power` serves it.
 * The tabular product is plain text: a `#` header naming the columns, then a
 * row every 5 min for the current UTC day,
 * `YYYY-MM-DD_HH:MM  YYYY-MM-DD_HH:MM  north  south`, the Observation time,
 * the Forecast time, and each hemisphere's power in GW (`n/a` when missing).
 * Only the newest row is served.
 *
 * Imported by an Edge route, so nothing in its graph may use the `@/` alias.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { AuroraHemisphericPower } from "./dataTypes.js";
import { SolarValidationError, parseUtcInstant } from "./normalization.js";

/** The column header; a different order or set is a changed contract. */
const COLUMNS =
  /^#\s*Observation\s+Forecast\s+North-Hemispheric-Power-Index\s+South-Hemispheric-Power-Index/;

const ROW =
  /^(\d{4}-\d{2}-\d{2})_(\d{2}:\d{2})\s+(\d{4}-\d{2}-\d{2})_(\d{2}:\d{2})\s+(\S+)\s+(\S+)$/;

/** SWPC's missing-data marker, as the header names it. */
const MISSING = "n/a";

/** A whole number of GW, as SWPC writes them. */
const GIGAWATTS = /^\d{1,5}$/;

/** An Observation time further ahead than this is a bad clock, not a nowcast. */
const MAX_FUTURE_MS = 10 * 60_000;

/** A power cell: a whole number of GW, null for `n/a`, undefined if unreadable. */
function power(cell: string): number | null | undefined {
  if (cell === MISSING) return null;
  return GIGAWATTS.test(cell) ? Number(cell) : undefined;
}

/**
 * The newest row, by Observation time, that is no more than 10 min ahead
 * and has at least one hemisphere's power.
 *
 * A body with no data row (only the header, or nothing) has nothing to
 * report and fails as empty: the product has no quiet state, so an empty
 * answer is never an envelope. A missing or reordered column header, or
 * data lines none of which read, fail as a changed contract.
 */
export function adaptAuroraPower(
  value: unknown,
): AdaptedProduct<AuroraHemisphericPower> {
  if (typeof value !== "string") {
    throw new SolarValidationError("Hemispheric power response must be text");
  }
  const lines = value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const dataLines = lines.filter((line) => !line.startsWith("#"));
  if (dataLines.length === 0) {
    throw new SolarValidationError(
      "Hemispheric power response has no data row",
      "empty",
    );
  }
  if (!lines.some((line) => COLUMNS.test(line))) {
    throw new SolarValidationError(
      "Hemispheric power response is missing its column header",
    );
  }

  const nowMs = Date.now();
  let readable = 0;
  let newestMs = -Infinity;
  let newest: AuroraHemisphericPower | null = null;
  for (const line of dataLines) {
    const match = ROW.exec(line);
    if (!match) continue;
    const [, obsDay, obsTime, fcDay, fcTime, northCell, southCell] = match;
    const atMs = parseUtcInstant(`${obsDay}T${obsTime}:00Z`);
    const forecastMs = parseUtcInstant(`${fcDay}T${fcTime}:00Z`);
    const north = power(northCell);
    const south = power(southCell);
    if (
      atMs === null ||
      forecastMs === null ||
      north === undefined ||
      south === undefined
    ) {
      continue;
    }
    readable += 1;
    if (atMs > nowMs + MAX_FUTURE_MS || (north === null && south === null)) {
      continue;
    }
    if (atMs > newestMs) {
      newestMs = atMs;
      newest = {
        observedAt: new Date(atMs).toISOString(),
        forecastAt: new Date(forecastMs).toISOString(),
        north,
        south,
      };
    }
  }
  if (readable === 0) {
    throw new SolarValidationError(
      "Hemispheric power response has no readable data row",
    );
  }
  if (!newest) {
    throw new SolarValidationError(
      "Hemispheric power response has no current row with a power",
      "timestamp",
    );
  }
  return { data: newest, observedAt: newest.observedAt };
}
