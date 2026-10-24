/**
 * P1b-0b (docs/designs/sun-3d/DESIGN.md §I3, §J7): NOAA SWPC's OVATION grid
 * as `/api/solar/aurora-edge` serves it. The panel's row 4 reads only the
 * oval's equatorward edge in each hemisphere, not the 65,160-cell grid
 * `/api/aurora` passes through for the globe.
 *
 * Each cell is placed by its geomagnetic (dipole) latitude through the app's
 * `getGeomagneticLatitude`, the same transform §I3 splits the D-RAP grid
 * with, so the edge and the 60 degree D-RAP split are on one scale.
 *
 * Imported by an Edge route, so nothing in its graph may use the `@/` alias.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { AuroraOvalEdge } from "./dataTypes.js";
import { SolarValidationError, parseUtcInstant } from "./normalization.js";
import { getGeomagneticLatitude } from "../utils/geomagnetic.js";

/** The probability, in percent, a cell needs to count as inside the oval. */
export const AURORA_EDGE_MIN_PROBABILITY_PCT = 10;

/**
 * Cells nearer the geomagnetic equator than this never set the edge.
 * OVATION's grid is not zero at the equator (the recorded run has hundreds
 * of 1-3 % cells there). A 10 % cell in that band would be model noise,
 * not the oval: row 4 reads ACTIVE from an edge below 55 degrees, so the
 * floor cannot hide a storm.
 */
export const AURORA_EDGE_MIN_GEOMAGNETIC_DEG = 30;

/** OVATION's column order; anything else is a changed contract. */
const DATA_FORMAT = "[Longitude, Latitude, Aurora]";

/** One cell per degree: longitudes 0 to 359 by latitudes -90 to 90. */
const LONGITUDES = 360;
const LATITUDES = 181;
export const OVATION_GRID_CELLS = LONGITUDES * LATITUDES;

/** An Observation Time further ahead than this is a bad clock, not a nowcast. */
const MAX_FUTURE_MS = 10 * 60_000;

function instant(value: unknown, field: string): number {
  const parsed = parseUtcInstant(value);
  if (parsed === null) {
    throw new SolarValidationError(
      `OVATION ${field} is not a UTC time`,
      "timestamp",
    );
  }
  return parsed;
}

/**
 * `[longitude, latitude, probability]` on the 1 degree grid, or a schema
 * failure naming the cell.
 */
function cell(value: unknown, index: number): [number, number, number] {
  const valid =
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((item) => typeof item === "number" && Number.isFinite(item)) &&
    Number.isInteger(value[0]) &&
    value[0] >= 0 &&
    value[0] < LONGITUDES &&
    Number.isInteger(value[1]) &&
    value[1] >= -90 &&
    value[1] <= 90 &&
    value[2] >= 0 &&
    value[2] <= 100;
  if (!valid) {
    throw new SolarValidationError(
      `OVATION cell ${index} is not [longitude, latitude, probability %]`,
    );
  }
  return value as [number, number, number];
}

/** Degrees to 0.1: the grid is 1 degree, so finer would be false precision. */
function tenth(degrees: number): number {
  return Math.round(degrees * 10) / 10;
}

/**
 * Per hemisphere, the lowest geomagnetic latitude of a cell at 10 % or more,
 * outside the 30 degree equatorial band; a hemisphere with no such cell has
 * no edge (null).
 *
 * Only the whole grid can say there is no aurora below a latitude, so every
 * cell of it must be there, once and well formed: a missing or malformed
 * cell could be the one that sets the edge. A grid that is not an object,
 * whose column order changed, whose times do not parse, or that is not
 * exactly the 1 degree grid fails as a changed contract; an empty grid is
 * empty data. Neither is ever read as an oval with no aurora.
 */
export function adaptOvationEdge(
  value: unknown,
): AdaptedProduct<AuroraOvalEdge> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SolarValidationError("OVATION response must be an object");
  }
  const body = value as Record<string, unknown>;
  if (body["Data Format"] !== DATA_FORMAT) {
    throw new SolarValidationError(
      `OVATION cells are no longer ${DATA_FORMAT}`,
    );
  }
  const observedMs = instant(body["Observation Time"], "Observation Time");
  if (observedMs > Date.now() + MAX_FUTURE_MS) {
    throw new SolarValidationError(
      "OVATION Observation Time is in the future",
      "timestamp",
    );
  }
  const forecastMs = instant(body["Forecast Time"], "Forecast Time");
  const coordinates = body.coordinates;
  if (!Array.isArray(coordinates)) {
    throw new SolarValidationError("OVATION coordinates must be an array");
  }
  if (coordinates.length === 0) {
    throw new SolarValidationError("OVATION grid has no cells", "empty");
  }
  if (coordinates.length !== OVATION_GRID_CELLS) {
    throw new SolarValidationError(
      `OVATION grid has ${coordinates.length} cells, not the ${OVATION_GRID_CELLS} of its 1 degree grid`,
    );
  }

  const seen = new Uint8Array(OVATION_GRID_CELLS);
  let north = Infinity;
  let south = Infinity;
  coordinates.forEach((item, index) => {
    const [longitude, latitude, probability] = cell(item, index);
    // With the count exact, no repeat means every cell is present.
    const slot = longitude * LATITUDES + latitude + 90;
    if (seen[slot]) {
      throw new SolarValidationError(
        `OVATION grid repeats the cell at ${longitude} E, ${latitude}`,
      );
    }
    seen[slot] = 1;
    if (probability < AURORA_EDGE_MIN_PROBABILITY_PCT) return;
    const geomagnetic = getGeomagneticLatitude(latitude, longitude);
    if (Math.abs(geomagnetic) < AURORA_EDGE_MIN_GEOMAGNETIC_DEG) return;
    if (geomagnetic >= 0) north = Math.min(north, geomagnetic);
    else south = Math.min(south, -geomagnetic);
  });

  const observedAt = new Date(observedMs).toISOString();
  return {
    data: {
      observedAt,
      forecastAt: new Date(forecastMs).toISOString(),
      edgeNorth: Number.isFinite(north) ? tenth(north) : null,
      edgeSouth: Number.isFinite(south) ? tenth(south) : null,
    },
    observedAt,
  };
}
