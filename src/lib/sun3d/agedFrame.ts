/**
 * The far side's image (docs/designs/sun-3d/DESIGN.md §C2 "Far side", §F4
 * row 20): an archived SDO/AIA full-disk frame from about half a synodic
 * rotation ago, when today's far side faced Earth. This module is the
 * contract between the page and `/api/solar/sun3d-aged-frame`: the
 * wavelengths the archive has, the window of times the route serves, the
 * time the page asks for and the URL it asks with.
 *
 * Imported by an Edge function: relative imports only (none needed).
 */

/** The AIA wavelengths GSFC's browse archive keeps at 1024 px. */
export const AGED_FRAME_WAVELENGTHS = [
  "094",
  "131",
  "171",
  "193",
  "211",
  "304",
] as const;
export type AgedFrameWavelength = (typeof AGED_FRAME_WAVELENGTHS)[number];

export function isAgedFrameWavelength(
  value: string,
): value is AgedFrameWavelength {
  return (AGED_FRAME_WAVELENGTHS as readonly string[]).includes(value);
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Half a Carrington synodic rotation (27.2753 d): the far side's centre
 * faced Earth this long ago.
 */
export const AGED_FRAME_AGE_MS = (27.2753 / 2) * DAY_MS;
/** The route serves frames observed this long ago at the least… */
export const AGED_FRAME_MIN_AGE_MS = 10 * DAY_MS;
/** …and at the most. */
export const AGED_FRAME_MAX_AGE_MS = 30 * DAY_MS;
/**
 * The closest frame may be this far from the time asked for. SDO's
 * eclipse seasons leave gaps of up to about 72 minutes; a longer gap means
 * no frame for that time.
 */
export const AGED_FRAME_MAX_GAP_MS = 6 * HOUR_MS;
/** The response header carrying the frame's observation time, UTC ISO 8601. */
export const AGED_FRAME_OBSERVED_HEADER = "X-Observed-At";

export const AGED_FRAME_PATH = "/api/solar/sun3d-aged-frame";

/**
 * The time the page asks for at `nowMs`: half a rotation ago, on the UTC
 * hour, so every visitor in that hour asks for the same URL and the CDN
 * answers it.
 */
export function agedFrameTargetMs(nowMs: number): number {
  return Math.floor((nowMs - AGED_FRAME_AGE_MS) / HOUR_MS) * HOUR_MS;
}

/** `2026-09-20T12:00:00Z`: a whole UTC hour, as the route takes it. */
function hourStamp(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 13)}:00:00Z`;
}

/** The same-origin URL of the frame closest to `targetMs`, a whole UTC hour. */
export function agedFrameUrl(
  wavelength: AgedFrameWavelength,
  targetMs: number,
): string {
  return `${AGED_FRAME_PATH}?wavelength=${wavelength}&at=${hourStamp(targetMs)}`;
}

/** `?at=`: a whole UTC hour, `YYYY-MM-DDTHH:00:00Z`. */
const HOUR_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):00:00Z$/;

export type AgedFrameRequest =
  | { ok: true; wavelength: AgedFrameWavelength; targetMs: number }
  | { ok: false; message: string };

/**
 * Validates a request's `wavelength` and `at` at `nowMs`: a wavelength the
 * archive keeps, and a whole UTC hour 10 to 30 days ago.
 */
export function parseAgedFrameRequest(
  params: URLSearchParams,
  nowMs: number,
): AgedFrameRequest {
  const wavelength = params.get("wavelength") ?? "";
  if (!isAgedFrameWavelength(wavelength)) {
    return {
      ok: false,
      message: `wavelength must be one of ${AGED_FRAME_WAVELENGTHS.join(", ")}`,
    };
  }
  const at = params.get("at") ?? "";
  const match = HOUR_INSTANT.exec(at);
  const targetMs = match ? Date.parse(at) : Number.NaN;
  // Date.parse rolls 2026-02-30 over into March: a real hour round-trips.
  if (!match || !Number.isFinite(targetMs) || hourStamp(targetMs) !== at) {
    return {
      ok: false,
      message: "at must be a whole UTC hour, YYYY-MM-DDTHH:00:00Z",
    };
  }
  const ageMs = nowMs - targetMs;
  if (ageMs < AGED_FRAME_MIN_AGE_MS || ageMs > AGED_FRAME_MAX_AGE_MS) {
    return { ok: false, message: "at must be 10 to 30 days ago" };
  }
  return { ok: true, wavelength, targetMs };
}
