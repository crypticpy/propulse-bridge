/**
 * #2854 (click-to-inspect data; docs/designs/sun-3d/DESIGN.md §H, §J7): NOAA
 * SWPC's daily region summary as `/api/solar/active-regions` serves it.
 * SWPC's `solar_regions.json` holds 30 report days, newest first, one row
 * per numbered region per day, each with the region's position rotated to
 * 24:00 UTC that day. The route serves the newest day's rows, plus the day
 * before's row of any region the newest day does not list yet: SWPC adds to
 * the current day as it numbers regions, and a region it has not reached is
 * still on the disk.
 *
 * SWPC's `longitude` is positive EAST; the served `longitude` is Stonyhurst,
 * positive WEST, like every other position the scene reads.
 *
 * Imported by an Edge route, so nothing in its graph may use the `@/` alias.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { SolarActiveRegion } from "./dataTypes.js";
import { SolarValidationError, parseUtcInstant } from "./normalization.js";

const DAY_MS = 24 * 60 * 60_000;

const REPORT_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** SWPC's location text, "N20E33"; a longitude of 100 or more prints as "W0*". */
const LOCATION = /^([NS])(\d{2})([EW])(\d{2,3})$/;

/** McIntosh: Zurich class, penumbra of the largest spot, spot distribution. */
const MCINTOSH = /^[ABCDEFH][xrsahk][xoic]$/;

/** Mount Wilson classes as SWPC codes them (B = beta, G = gamma, D = delta). */
const MOUNT_WILSON = new Set(["A", "B", "G", "BG", "BD", "GD", "BGD"]);

type Row = Record<string, unknown>;

interface Parsed {
  dayMs: number;
  region: SolarActiveRegion;
}

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

/**
 * A JSON number inside its range, or null: never clamped, and never read out
 * of a string, so a reshaped row is refused rather than misread.
 */
function bounded(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && value >= min && value <= max
    ? value
    : null;
}

function whole(value: unknown, max: number): number | null {
  const number = bounded(value, 0, max);
  return number !== null && Number.isInteger(number) ? number : null;
}

/**
 * Whether SWPC's location text, when it reads in full, names the same
 * position as the row's numbers: a row whose two disagree (a sign flipped
 * on one side) is not trusted for either.
 */
function locationAgrees(
  location: unknown,
  latitude: number,
  eastLongitude: number,
): boolean {
  if (typeof location !== "string") return true;
  const match = LOCATION.exec(location);
  if (!match) return true;
  const [, ns, lat, ew, lon] = match;
  return (
    (ns === "N" ? 1 : -1) * Number(lat) === latitude &&
    (ew === "E" ? 1 : -1) * Number(lon) === eastLongitude
  );
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * One region from an SWPC row, or null when the row has no readable region
 * number, report day or position. A solar position is within 90 degrees of
 * the equator and, rotated to the day's end, within 180 of the central
 * meridian (SWPC carries a region a little past the limb, to about 110).
 */
function parse(row: Row): Parsed | null {
  const region = whole(row.region, 99_999);
  const day = row.observed_date;
  if (region === null || region === 0) return null;
  if (typeof day !== "string" || !REPORT_DAY.test(day)) return null;
  const dayMs = parseUtcInstant(`${day}T00:00:00Z`);
  const latitude = bounded(row.latitude, -90, 90);
  const eastLongitude = bounded(row.longitude, -180, 180);
  if (dayMs === null || latitude === null || eastLongitude === null) {
    return null;
  }
  if (!locationAgrees(row.location, latitude, eastLongitude)) return null;
  const firstMs = parseUtcInstant(row.first_date);
  return {
    dayMs,
    region: {
      region,
      reportDate: iso(dayMs),
      positionAt: iso(dayMs + DAY_MS),
      latitude,
      // `0 - x` keeps a central-meridian region at 0, never -0.
      longitude: 0 - eastLongitude,
      carringtonLongitude: bounded(row.carrington_longitude, 0, 360),
      area: whole(row.area, 10_000),
      spotClass:
        typeof row.spot_class === "string" && MCINTOSH.test(row.spot_class)
          ? row.spot_class
          : null,
      numberSpots: whole(row.number_spots, 1_000),
      magClass:
        typeof row.mag_class === "string" && MOUNT_WILSON.has(row.mag_class)
          ? row.mag_class
          : null,
      departed: row.status === "d",
      cXrayEvents: whole(row.c_xray_events, 1_000),
      mXrayEvents: whole(row.m_xray_events, 1_000),
      xXrayEvents: whole(row.x_xray_events, 1_000),
      cFlareProbability: whole(row.c_flare_probability, 100),
      mFlareProbability: whole(row.m_flare_probability, 100),
      xFlareProbability: whole(row.x_flare_probability, 100),
      protonProbability: whole(row.proton_probability, 100),
      firstDate: firstMs === null ? null : iso(firstMs),
    },
  };
}

/**
 * The newest report day's regions, sorted by number, with the day before's
 * row of each region still on the disk then (not departed) that the newest
 * day does not list. A report day after today (UTC) is a bad clock and is
 * skipped. At most `maxRows`.
 *
 * An empty summary is `[]`, observed as of this fetch (the policy's
 * `observedAtWhenEmpty`). A non-array, or a non-empty one in which no row
 * reads (a region number, a report day and a position that agrees with its
 * location text), is a changed contract, never a spotless Sun.
 */
export function adaptSolarRegions(
  value: unknown,
  maxRows = 60,
): AdaptedProduct<SolarActiveRegion[]> {
  if (!Array.isArray(value)) {
    throw new SolarValidationError("Solar region response must be an array");
  }
  const nowMs = Date.now();
  const todayMs = nowMs - (nowMs % DAY_MS);

  const parsed: Parsed[] = [];
  for (const item of value) {
    const row = record(item);
    const region = row ? parse(row) : null;
    if (region) parsed.push(region);
  }
  if (value.length > 0 && parsed.length === 0) {
    throw new SolarValidationError(
      "Solar region response has no row with a readable region, report day and position",
    );
  }

  const current = parsed.filter((entry) => entry.dayMs <= todayMs);
  if (current.length === 0) {
    if (parsed.length > 0) {
      throw new SolarValidationError(
        "Solar region response has no report day up to today",
        "timestamp",
      );
    }
    return { data: [], observedAt: iso(nowMs) };
  }

  const newestMs = Math.max(...current.map((entry) => entry.dayMs));
  const byRegion = new Map<number, SolarActiveRegion>();
  for (const entry of current) {
    if (entry.dayMs === newestMs)
      byRegion.set(entry.region.region, entry.region);
  }
  for (const entry of current) {
    if (
      entry.dayMs === newestMs - DAY_MS &&
      !entry.region.departed &&
      !byRegion.has(entry.region.region)
    ) {
      byRegion.set(entry.region.region, entry.region);
    }
  }

  const data = [...byRegion.values()]
    .sort((left, right) => left.region - right.region)
    .slice(0, Math.max(1, maxRows));
  return { data, observedAt: iso(newestMs) };
}
