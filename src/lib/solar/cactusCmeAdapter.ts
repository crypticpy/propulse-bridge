/**
 * SIDC CACTus near-real-time LASCO CME catalogue (`cmecat.txt`), the CME
 * product's independent fallback when NASA CCMC's DONKI is down (#2204).
 *
 * CACTus is the Royal Observatory of Belgium's automated detector run on
 * SOHO/LASCO C2 and C3 images. It shares no infrastructure with CCMC. It
 * measures each CME in the plane of the sky: onset time t0, principal angle,
 * angular width and median speed. It has no cone fit, so latitude, longitude,
 * half-angle and the 21.5 solar-radii time stay null, and there is no analyst
 * note. "Flow" rows are what CACTus itself calls suspicious detections; they
 * are left out.
 *
 * Imported by `api/solar/cme.ts`, so imports stay relative (edge bundling).
 */
import type { AdaptedProduct } from "./adapters";
import type { CmeAnalysisPoint } from "./dataTypes";
import {
  SolarValidationError,
  normalizeTimeSeries,
  toFiniteNumber,
} from "./normalization.js";

/** The CME table header, as recorded from the live catalogue on 2026-10-01. */
const CME_TABLE_HEADER =
  /^# CME \|\s*t0\s*\|\s*dt0\s*\|\s*pa\s*\|\s*da\s*\|\s*v\s*\|\s*dv\s*\|\s*minv\s*\|\s*maxv\s*\|\s*halo\?\s*$/m;

/** `  last c2: 2026/10/01  09:48:22.743 23901661.fts` */
const LAST_FRAME =
  /^\s*last\s+c[23]:\s*(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/gm;

/** `2026/10/01 03:00` */
const ONSET = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/;

function utc(
  year: string,
  month: string,
  day: string,
  hour: string,
  minute: string,
  second = "00",
): number | null {
  const parsed = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

/** The newest LASCO frame the catalogue covers: its heartbeat. */
function newestFrame(text: string): number | null {
  let newest: number | null = null;
  for (const match of text.matchAll(LAST_FRAME)) {
    const at = utc(match[1], match[2], match[3], match[4], match[5], match[6]);
    if (at !== null && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

function cmeRow(line: string): CmeAnalysisPoint | null {
  const columns = line.split("|").map((column) => column.trim());
  if (columns.length < 10 || !/^\d+$/.test(columns[0])) return null;
  const onset = ONSET.exec(columns[1]);
  const startMs = onset
    ? utc(onset[1], onset[2], onset[3], onset[4], onset[5])
    : null;
  const speed = toFiniteNumber(columns[5]);
  if (startMs === null || speed === null || speed <= 0 || speed > 10_000) {
    return null;
  }
  return {
    time21_5: null,
    startTime: new Date(startMs).toISOString(),
    latitude: null,
    longitude: null,
    halfAngle: null,
    speed,
    type: "",
    note: "",
    catalog: "CACTus",
    link: "",
    activityId: null,
  };
}

/**
 * Adapt `cmecat.txt`. `observedAt` is the newest LASCO frame CACTus has
 * processed, so a caller can tell a frozen catalogue from a quiet Sun. A
 * changed table header or a missing frame line is a schema failure, not an
 * empty week.
 */
export function adaptCactusCmes(
  text: string,
  maxRows = 24,
  now = Date.now(),
): AdaptedProduct<CmeAnalysisPoint[]> {
  const header = CME_TABLE_HEADER.exec(text);
  if (!header) {
    throw new SolarValidationError("CACTus catalogue has no CME table header");
  }
  const frameAt = newestFrame(text);
  if (frameAt === null) {
    throw new SolarValidationError(
      "CACTus catalogue does not say which LASCO frames it covers",
      "timestamp",
    );
  }
  const observedAt = new Date(frameAt).toISOString();

  // The CME rows run from the header to the first blank or comment line
  // (the "Flow" table follows after one).
  const lines = text.slice(header.index + header[0].length).split(/\r?\n/).slice(1);
  const rows: string[] = [];
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) break;
    rows.push(line);
  }
  if (rows.length === 0) return { data: [], observedAt };

  const points = rows
    .map(cmeRow)
    .filter((point): point is CmeAnalysisPoint => point !== null);
  const data = normalizeTimeSeries(points, {
    timestamp: (point) => point.startTime ?? "",
    maxRows,
    maxFutureMs: 60 * 60_000,
    now,
  });
  return { data, observedAt };
}
