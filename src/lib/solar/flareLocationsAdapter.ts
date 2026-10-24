/**
 * P2-0 (docs/designs/sun-3d/DESIGN.md §F4 rows 12-13, §J7): NOAA SWPC's GOES
 * flare lists as `/api/solar/flare-locations` serves them. Class, timing and
 * peak flux come from the XRS flare list (`xray-flares-7-day.json`), which
 * has no location; the flare site comes from SUVI's flare-location list
 * (`suvi-flares-7-day.json`), which has no class: a row every 4 min while
 * SUVI tracks a flare, with a position per channel (94 and 131 Å). The two
 * join on time: a SUVI fix belongs to the XRS flare whose start-to-end span
 * holds it, the latest-starting one when two do. The region SWPC credits a
 * flare to comes from its edited events list (`edited_events.json`, #2854):
 * the X-ray (`XRA`) event with the flare's start and peak. That list is
 * optional: without it every flare's region is null and the answer carries a
 * warning.
 *
 * Imported by an Edge route, so nothing in its graph may use the `@/` alias.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { FlareLocation } from "./dataTypes.js";
import {
  SolarValidationError,
  latestTimestamp,
  parseUtcInstant,
  toFiniteNumber,
} from "./normalization.js";
import { FLARE_LOCATIONS_WINDOW_HOURS } from "./sourcePolicies.js";

/** Clock skew allowed on a list time, as `adaptXrayFlares` allows the XRS list. */
const MAX_FUTURE_MS = 5 * 60_000;

const WINDOW_MS = FLARE_LOCATIONS_WINDOW_HOURS * 60 * 60_000;

/** A GOES class: A, B, C, M or X and the multiplier ("C8.6", "X12.3"). */
const FLARE_CLASS = /^[ABCMX]\d+(?:\.\d+)?$/;

/**
 * SUVI's channels in the order they are trusted for the site: 131 Å images
 * 10 MK flare plasma, 94 Å 6 MK. The two agreed within 0.15 degree on the
 * recorded fixes.
 */
const CHANNELS = ["131", "94"] as const;

/**
 * How far an edited X-ray event's start and peak may sit from the XRS
 * flare's: SWPC lists each event once per GOES satellite, and the two
 * satellites' times differ by up to a minute.
 */
const EVENT_MATCH_MS = 2 * 60_000;

const EVENTS_UNAVAILABLE =
  "SWPC's edited events list was unavailable: no flare carries a region";
const EVENTS_UNREADABLE =
  "SWPC's edited events list was unreadable: no flare carries a region";

type Row = Record<string, unknown>;

interface Flare {
  startMs: number;
  peakMs: number;
  endMs: number | null;
  flareClass: string;
  peakFlux: number | null;
}

interface Fix {
  atMs: number;
  latitude: number;
  longitude: number;
}

interface XrayEvent {
  startMs: number;
  peakMs: number;
  region: number | null;
}

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function list(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new SolarValidationError(`${label} response must be an array`);
  }
  return value;
}

/** A list time no later than the allowed skew past now, or null. */
function pastInstant(value: unknown, nowMs: number): number | null {
  const parsed = parseUtcInstant(value);
  return parsed !== null && parsed <= nowMs + MAX_FUTURE_MS ? parsed : null;
}

/**
 * A JSON number inside its range, or null: never clamped, and never read out
 * of a string or an array, so a reshaped position block is refused. The
 * range test also refuses NaN and the infinities.
 */
function bounded(value: unknown, limit: number): number | null {
  return typeof value === "number" && Math.abs(value) <= limit ? value : null;
}

/**
 * One classified flare from an XRS row, or null when the row has no usable
 * maximum or its times do not hold together. NOAA marks a time it does not
 * know yet as null (or "Unk"); a missing end is a flare still in progress.
 */
function flare(row: Row, startMs: number, nowMs: number): Flare | null {
  const peakMs = pastInstant(row.max_time, nowMs);
  const flareClass = row.max_class;
  if (
    peakMs === null ||
    peakMs < startMs ||
    typeof flareClass !== "string" ||
    !FLARE_CLASS.test(flareClass)
  ) {
    return null;
  }
  let endMs: number | null = null;
  if (row.end_time != null && row.end_time !== "Unk") {
    endMs = parseUtcInstant(row.end_time);
    if (endMs === null || endMs < peakMs) return null;
  }
  const flux = toFiniteNumber(row.max_xrlong);
  return {
    startMs,
    peakMs,
    endMs,
    flareClass,
    peakFlux: flux !== null && flux > 0 ? flux : null,
  };
}

/**
 * The flare site from a SUVI row's Stonyhurst block, from the first channel
 * that holds both coordinates in range; null when none does (SUVI gives a
 * limb flare no Stonyhurst position). GOES images the Earth-facing
 * hemisphere, so an on-disk site lies within 90 degrees of the central
 * meridian: a longitude beyond it is bad data, not a far-side flare.
 */
function site(stonyhurst: Row): { latitude: number; longitude: number } | null {
  for (const channel of CHANNELS) {
    const position = record(stonyhurst[channel]);
    const latitude = bounded(position?.lat, 90);
    const longitude = bounded(position?.lon, 90);
    if (latitude !== null && longitude !== null) return { latitude, longitude };
  }
  return null;
}

/**
 * Each SUVI fix placed with exactly one flare, so no two flares are drawn at
 * one site: the flare with the latest start among those whose span holds
 * the fix. NOAA often ends one flare the minute the next begins, and a fix
 * at that minute goes to the one beginning. A flare still in progress spans
 * to the next flare's start, else to now. Each flare then takes its fix
 * nearest the peak, the earlier on a tie (the first listed at one time).
 */
function placeFixes(
  flares: readonly Flare[],
  fixes: readonly Fix[],
  nowMs: number,
): Map<Flare, Fix> {
  const byStart = [...flares].sort((left, right) => left.startMs - right.startMs);
  const spans = byStart.map((candidate, index) => ({
    flare: candidate,
    endMs: candidate.endMs ?? byStart[index + 1]?.startMs ?? nowMs,
  }));
  const placed = new Map<Flare, Fix>();
  for (const fix of fixes) {
    let owner: Flare | null = null;
    for (const span of spans) {
      if (span.flare.startMs > fix.atMs) break;
      if (fix.atMs <= span.endMs) owner = span.flare;
    }
    if (!owner) continue;
    const best = placed.get(owner);
    const distance = Math.abs(fix.atMs - owner.peakMs);
    const bestDistance = best ? Math.abs(best.atMs - owner.peakMs) : Infinity;
    if (
      distance < bestDistance ||
      (best && distance === bestDistance && fix.atMs < best.atMs)
    ) {
      placed.set(owner, fix);
    }
  }
  return placed;
}

/**
 * The X-ray events of SWPC's edited events list, or null when the list is
 * not an array or, being non-empty, has no row with a type and a readable
 * start. Times carry no zone and are UTC. A region is a whole NOAA number
 * as SWPC lists it, else null.
 */
function xrayEvents(value: unknown): XrayEvent[] | null {
  if (!Array.isArray(value)) return null;
  let recognized = 0;
  const events: XrayEvent[] = [];
  for (const item of value) {
    const row = record(item);
    const startMs = row ? parseUtcInstant(row.begin_datetime) : null;
    if (!row || startMs === null || typeof row.type !== "string") continue;
    recognized += 1;
    const peakMs = parseUtcInstant(row.max_datetime);
    if (row.type !== "XRA" || peakMs === null) continue;
    const region =
      typeof row.region === "number" &&
      Number.isInteger(row.region) &&
      row.region > 0 &&
      row.region < 100_000
        ? row.region
        : null;
    events.push({ startMs, peakMs, region });
  }
  return value.length > 0 && recognized === 0 ? null : events;
}

/**
 * The region of the X-ray events with the flare's start and peak, each
 * within 2 min; null when none names one, or when they name different ones.
 */
function regionOf(candidate: Flare, events: readonly XrayEvent[]): number | null {
  const regions = new Set<number>();
  for (const event of events) {
    if (
      event.region !== null &&
      Math.abs(event.startMs - candidate.startMs) <= EVENT_MATCH_MS &&
      Math.abs(event.peakMs - candidate.peakMs) <= EVENT_MATCH_MS
    ) {
      regions.add(event.region);
    }
  }
  return regions.size === 1 ? [...regions][0] : null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The flares that peaked in the last 48 h, newest first, at most `maxRows`,
 * one per start time (the list's later usable report of a flare wins),
 * each placed at the SUVI fix nearest its peak among the fixes it owns, or
 * left unlocated, and credited to the region of its edited X-ray event.
 *
 * A flare-free window, or two empty lists, is `[]`, observed as of this
 * fetch (the policy's `observedAtWhenEmpty`). A list that is not an array,
 * or a non-empty one in which no row has a readable, non-future time (a start
 * for XRS; a time and a Stonyhurst block for SUVI), is a changed contract,
 * never a quiet sun. The edited events list (`events`) never fails the
 * answer: missing (undefined, the route could not fetch it) or unreadable,
 * every region is null and the answer says so in its warnings.
 */
export function adaptFlareLocations(
  value: unknown,
  maxRows = 100,
): AdaptedProduct<FlareLocation[]> {
  const body = record(value);
  if (!body) {
    throw new SolarValidationError("Flare-location input must be an object");
  }
  const xrayRows = list(body.xrayFlares, "XRS flare list");
  const suviRows = list(body.suviFlares, "SUVI flare-location list");
  const nowMs = Date.now();

  let xrayRecognized = 0;
  const byStart = new Map<number, Flare>();
  for (const item of xrayRows) {
    const row = record(item);
    const startMs = row ? pastInstant(row.begin_time, nowMs) : null;
    if (!row || startMs === null) continue;
    xrayRecognized += 1;
    const parsed = flare(row, startMs, nowMs);
    if (parsed) byStart.set(startMs, parsed);
  }
  if (xrayRows.length > 0 && xrayRecognized === 0) {
    throw new SolarValidationError(
      "XRS flare list has no row with a readable start time",
    );
  }

  let suviRecognized = 0;
  const fixes: Fix[] = [];
  for (const item of suviRows) {
    const row = record(item);
    const atMs = row ? pastInstant(row.time_tag, nowMs) : null;
    const stonyhurst = record(row?.flloc_stonyhurst);
    if (atMs === null || !stonyhurst) continue;
    suviRecognized += 1;
    const position = site(stonyhurst);
    if (position) fixes.push({ atMs, ...position });
  }
  if (suviRows.length > 0 && suviRecognized === 0) {
    throw new SolarValidationError(
      "SUVI flare-location list has no row with a readable time and a Stonyhurst position block",
    );
  }

  const events = body.events === undefined ? null : xrayEvents(body.events);
  const warnings =
    events !== null
      ? []
      : [body.events === undefined ? EVENTS_UNAVAILABLE : EVENTS_UNREADABLE];

  const placed = placeFixes([...byStart.values()], fixes, nowMs);
  const fromMs = nowMs - WINDOW_MS;
  const data = [...byStart.values()]
    .filter((candidate) => candidate.peakMs >= fromMs)
    .sort((left, right) => right.peakMs - left.peakMs)
    .slice(0, Math.max(1, maxRows))
    .map((candidate): FlareLocation => {
      const fix = placed.get(candidate);
      return {
        startTime: iso(candidate.startMs),
        peakTime: iso(candidate.peakMs),
        endTime: candidate.endMs === null ? null : iso(candidate.endMs),
        flareClass: candidate.flareClass,
        peakFlux: candidate.peakFlux,
        latitude: fix?.latitude ?? null,
        longitude: fix?.longitude ?? null,
        locatedAt: fix ? iso(fix.atMs) : null,
        region: events ? regionOf(candidate, events) : null,
      };
    });

  return {
    data,
    observedAt:
      data.length > 0
        ? latestTimestamp(data, (row) => row.peakTime)
        : iso(nowMs),
    ...(warnings.length ? { warnings } : {}),
  };
}
