/**
 * P1b-0a (docs/designs/sun-3d/DESIGN.md §J7): NASA DONKI's `CME` endpoint as
 * `/api/solar/cme-arrivals` serves it. One row per CME activity: its most
 * accurate analysis and that analysis's latest WSA-Enlil run, which carries
 * the predicted shock arrival at Earth and the Kp forecast. Rows join
 * `/api/solar/cme`'s on `activityId` (`adaptCme` keeps the analysis's
 * `associatedCMEID`).
 *
 * Imported by api/ (a Node function), so every relative import carries `.js`.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { CmeArrival } from "./dataTypes.js";
import {
  SolarValidationError,
  latestTimestamp,
  parseUtcInstant,
  toFiniteNumber,
} from "./normalization.js";

/** An activity starting further ahead than this is a bad clock, not a CME. */
const MAX_FUTURE_MS = 60 * 60_000;

/** DONKI's source location: "N11W48", "S08W112" past the west limb. */
const SOURCE_LOCATION = /^[NS]\d{1,2}[EW]\d{1,3}$/;

/** A DONKI flare activity id: the flare's start time, then `-FLR-` and a count. */
const FLARE_ID = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-FLR-\d+$/;

type Row = Record<string, unknown>;

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function records(value: unknown): Row[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const row = record(item);
        return row ? [row] : [];
      })
    : [];
}

/** An instant as ISO 8601, or null when DONKI has none. */
function instant(value: unknown): string | null {
  const parsed = parseUtcInstant(value);
  return parsed === null ? null : new Date(parsed).toISOString();
}

/** A number inside its physical range, or null: never clamped. */
function bounded(value: unknown, min: number, max: number): number | null {
  const number = toFiniteNumber(value);
  return number !== null && number >= min && number <= max ? number : null;
}

/** km/s: positive, and under the 10,000 km/s `adaptCme` also refuses. */
function speed(value: unknown): number | null {
  const number = toFiniteNumber(value);
  return number !== null && number > 0 && number <= 10_000 ? number : null;
}

function flag(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/**
 * The activities an Enlil run modelled together (DONKI's `cmeIDs`), sorted
 * and once each. DONKI runs CMEs close in time as one run, so two activities
 * can carry the same run and the same shock; the run always includes its
 * own activity.
 */
function runCmeIds(run: Row, activityId: string): string[] {
  const listed = Array.isArray(run.cmeIDs)
    ? run.cmeIDs.filter(
        (id): id is string => typeof id === "string" && id !== "",
      )
    : [];
  return [...new Set([...listed, activityId])].sort();
}

/** DONKI's source location as it writes it, or null ("" when it has none). */
function sourceLocation(value: unknown): string | null {
  return typeof value === "string" && SOURCE_LOCATION.test(value)
    ? value
    : null;
}

/** DONKI's NOAA region number, a positive whole number, or null. */
function activeRegionNum(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value < 100_000
    ? value
    : null;
}

/** The flares among the activity's linked events, sorted and once each. */
function linkedFlareIds(activity: Row): string[] {
  const ids = records(activity.linkedEvents)
    .map((event) => event.activityID)
    .filter((id): id is string => typeof id === "string" && FLARE_ID.test(id));
  return [...new Set(ids)].sort();
}

/** The analysis's newest Enlil run and when it finished, if it has one. */
function latestRun(analysis: Row): { run: Row; completedMs: number } | null {
  let latest: { run: Row; completedMs: number } | null = null;
  for (const run of records(analysis.enlilList)) {
    const completedMs = parseUtcInstant(run.modelCompletionTime);
    if (completedMs === null) continue;
    if (!latest || completedMs >= latest.completedMs) {
      latest = { run, completedMs };
    }
  }
  return latest;
}

/**
 * The analysis DONKI flags most accurate. DONKI can flag more than one per
 * activity (a leading-edge and a shock fit, recorded 2026-10-03): the one
 * with the newest Enlil run wins, since that run is the forecast that stands;
 * with no run on any of them, the newest submission.
 */
function mostAccurate(
  activity: Row,
): { analysis: Row; run: Row | null } | null {
  const flagged = records(activity.cmeAnalyses).filter(
    (analysis) => analysis.isMostAccurate === true,
  );
  let best: { analysis: Row; run: Row | null; rank: [number, number] } | null =
    null;
  for (const analysis of flagged) {
    const latest = latestRun(analysis);
    const rank: [number, number] = [
      latest?.completedMs ?? -Infinity,
      parseUtcInstant(analysis.submissionTime) ?? -Infinity,
    ];
    if (
      !best ||
      rank[0] > best.rank[0] ||
      (rank[0] === best.rank[0] && rank[1] >= best.rank[1])
    ) {
      best = { analysis, run: latest?.run ?? null, rank };
    }
  }
  return best && { analysis: best.analysis, run: best.run };
}

function arrival(activity: Row, nowMs: number): CmeArrival | null {
  const activityId = activity.activityID;
  const startMs = parseUtcInstant(activity.startTime);
  if (
    typeof activityId !== "string" ||
    activityId === "" ||
    startMs === null ||
    startMs > nowMs + MAX_FUTURE_MS
  ) {
    return null;
  }
  const chosen = mostAccurate(activity);
  const analysis = chosen?.analysis ?? {};
  const run = chosen?.run ?? null;
  return {
    activityId,
    startTime: new Date(startMs).toISOString(),
    link: typeof activity.link === "string" ? activity.link : "",
    submissionTime: instant(analysis.submissionTime),
    time21_5: instant(analysis.time21_5),
    latitude: bounded(analysis.latitude, -90, 90),
    longitude: bounded(analysis.longitude, -180, 180),
    halfAngle: bounded(analysis.halfAngle, 0, 180),
    speed: speed(analysis.speed),
    modelCompletionTime: run ? instant(run.modelCompletionTime) : null,
    estimatedShockArrivalTime: run
      ? instant(run.estimatedShockArrivalTime)
      : null,
    isEarthGB: run ? flag(run.isEarthGB) : null,
    isEarthMinorImpact: run ? flag(run.isEarthMinorImpact) : null,
    kp_18: run ? bounded(run.kp_18, 0, 9) : null,
    kp_90: run ? bounded(run.kp_90, 0, 9) : null,
    kp_135: run ? bounded(run.kp_135, 0, 9) : null,
    kp_180: run ? bounded(run.kp_180, 0, 9) : null,
    runCmeIds: run ? runCmeIds(run, activityId) : [],
    sourceLocation: sourceLocation(activity.sourceLocation),
    activeRegionNum: activeRegionNum(activity.activeRegionNum),
    linkedFlareIds: linkedFlareIds(activity),
  };
}

/**
 * Rows run oldest first by start time, one per activity id, keeping the
 * newest `maxRows`. `fetchedAt` is when DONKI sent `value`; a quiet window
 * (`[]`) has no CME to date it by, so it is observed as of that fetch (the
 * policy's `observedAtWhenEmpty`). A non-empty answer with no usable
 * activity is a changed contract, never a quiet week.
 */
export function adaptCmeArrivals(
  value: unknown,
  maxRows = 100,
  fetchedAt = new Date().toISOString(),
): AdaptedProduct<CmeArrival[]> {
  if (!Array.isArray(value)) {
    throw new SolarValidationError("CME activity response must be an array");
  }
  if (value.length === 0) return { data: [], observedAt: fetchedAt };

  const nowMs = Date.now();
  const byId = new Map<string, CmeArrival>();
  for (const item of value) {
    const row = record(item);
    const parsed = row ? arrival(row, nowMs) : null;
    if (parsed) byId.set(parsed.activityId, parsed);
  }
  if (byId.size === 0) {
    throw new SolarValidationError(
      "CME activity response has no usable activity (an id and a start time)",
    );
  }
  const data = [...byId.values()]
    .sort(
      (left, right) =>
        Date.parse(left.startTime) - Date.parse(right.startTime) ||
        (left.activityId < right.activityId ? -1 : 1),
    )
    .slice(-Math.max(1, maxRows));
  return { data, observedAt: latestTimestamp(data, (row) => row.startTime) };
}
