/**
 * Activation feed parsing, shared by the collector's `activations` job and
 * /api/activation/spots (#4027).
 *
 * POTA and WWFF expose public spot feeds. SOTA's own API requires prior
 * approval for AI-authored clients, so SOTA comes from the documented
 * ParksnPeaks read-only syndication feed instead of SOTA infrastructure.
 * Each provider is bounded, normalized, and degraded independently so one
 * volunteer service cannot blank the other programmes. CANParks was retired
 * (#4091): its API host stopped resolving, and Canadian parks are spotted on
 * POTA under their CA- references.
 *
 * Two steps, so the collector can store every spot and the endpoint can still
 * answer exactly what the per-request fetcher did:
 *
 * - `feed.parse(rows)` is time-independent. It keeps every row a provider
 *   sent that names an activation, QRT/TEST/IGNORE status rows included
 *   (`terminal`), whatever its age. The collector stores these.
 * - `selectCurrentSpots(spots, nowMs)` applies the 2 h freshness rule, a
 *   spot's own expiry when it names one, newest-first deduplication per
 *   activation (a newer status row suppresses an older live spot) and the
 *   per-programme cap.
 *
 * This module imports nothing: api/ reaches it by relative path (Vercel
 * bundles functions without tsconfig paths) and the collector compiles it
 * under NodeNext. Its types restate src/types/activationSpots.ts, which the
 * collector cannot import (rootDir); the api handler assigns its output to
 * those types, so a drift fails `typecheck:api`.
 */

export type ActivationProgram = "POTA" | "SOTA" | "WWFF" | "WWBOTA";

export type ActivationFeedStatus = "ok" | "unavailable" | "invalid";

/** One provider row as parsed, before any time rule applies. */
export interface ParsedActivationSpot {
  program: ActivationProgram;
  /** The provider's id for the spot (fallback: callsign and time), unique per programme. */
  sourceSpotId: string;
  callsign: string;
  reference: string;
  referenceName: string;
  /** Null only on a terminal row: a QRT needs no frequency to end an activation. */
  frequencyKHz: number | null;
  mode: string;
  comments: string;
  spotter: string;
  spottedAt: string;
  /** QRT, TEST or IGNORE: the row ends (or voids) the activation instead of spotting it. */
  terminal: boolean;
  latitude?: number;
  longitude?: number;
  grid?: string;
  /**
   * The provider's own expiry for the spot. No live feed sends one: CANParks,
   * the feed that did, was retired (#4091). Selection still honours it.
   */
  expiresAt?: string;
  originSource?: string;
  originLabel?: string;
}

/** A spot the endpoint serves: the `ActivationSpot` of src/types/activationSpots.ts. */
export interface CurrentActivationSpot {
  id: string;
  program: ActivationProgram;
  callsign: string;
  reference: string;
  referenceName: string;
  frequencyKHz: number;
  mode: string;
  comments: string;
  spotter: string;
  spottedAt: string;
  latitude?: number;
  longitude?: number;
  grid?: string;
  expiresAt?: string;
  originSource?: string;
  originLabel?: string;
}

export interface ActivationFeed {
  program: ActivationProgram;
  source: string;
  sourceUrl: string;
  feedUrl: string;
  matchesRow: (row: unknown) => boolean;
  parse: (rows: unknown[]) => ParsedActivationSpot[];
}

export interface ActivationFeedResult {
  status: ActivationFeedStatus;
  spots: ParsedActivationSpot[];
}

const MAX_BODY_BYTES = 1_500_000;
const MAX_ROWS_PER_SOURCE = 100;
/**
 * Rows of one feed the collector stores per poll and the endpoint reads per
 * programme, newest by spot time: ten times the per-programme selection cap,
 * room for respots and status rows. The rows past it are the oldest, which
 * can never suppress a newer spot, so the selection over the newest rows
 * matches the selection over all of them. A feed sending more is truncated
 * and the collector reports it (#4027).
 */
export const MAX_ROWS_PER_FEED_POLL = 1_000;
/** The freshness rule: a spot older than this is not a current activation. */
export const MAX_SPOT_AGE_MS = 2 * 60 * 60 * 1000;
/** How far ahead of now a spot time may be and still count as current. */
export const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const SOTA_CALLSIGN_KEYS = [
  "actCallsign",
  "CallSign",
  "activatorCallsign",
  "callsign",
] as const;
const SOTA_REFERENCE_KEYS = [
  "actSite",
  "WWFFID",
  "summitCode",
  "reference",
] as const;
const SOTA_FREQUENCY_KEYS = ["actFreq", "Freq", "frequency"] as const;
const SOTA_TIME_KEYS = [
  "actTime",
  "actDateTime",
  "spotTime",
  "dateTime",
  "timeStamp",
  "timestamp",
] as const;

function objectRow(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function firstValue(
  row: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
}

function hasOwnKey(row: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, key);
}

function hasAnyOwnKey(
  row: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  return keys.some((key) => hasOwnKey(row, key));
}

function matchesPotaRow(value: unknown): boolean {
  const row = objectRow(value);
  return (
    row !== null &&
    ["activator", "reference", "frequency", "spotTime"].every((key) =>
      hasOwnKey(row, key),
    )
  );
}

function matchesSotaRow(value: unknown): boolean {
  const row = objectRow(value);
  return (
    row !== null &&
    hasAnyOwnKey(row, SOTA_CALLSIGN_KEYS) &&
    hasAnyOwnKey(row, SOTA_REFERENCE_KEYS) &&
    (hasAnyOwnKey(row, SOTA_FREQUENCY_KEYS) ||
      hasOwnKey(row, "frequency_khz")) &&
    hasAnyOwnKey(row, SOTA_TIME_KEYS)
  );
}

function matchesWwffRow(value: unknown): boolean {
  const row = objectRow(value);
  return (
    row !== null &&
    ["activator", "reference", "frequency_khz"].every((key) =>
      hasOwnKey(row, key),
    ) &&
    (hasOwnKey(row, "spot_time") || hasOwnKey(row, "spot_time_formatted"))
  );
}

function matchesWwbotaRow(value: unknown): boolean {
  const row = objectRow(value);
  return Boolean(
    row &&
    typeof row.call === "string" &&
    typeof row.time === "string" &&
    Array.isArray(row.references),
  );
}

function cleanString(value: unknown, maxLength = 160): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function finiteNumber(value: unknown): number | null {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && value.trim() === "")
  ) {
    return null;
  }
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function coordinate(
  value: unknown,
  min: number,
  max: number,
): number | undefined {
  const number = finiteNumber(value);
  return number !== null && number >= min && number <= max ? number : undefined;
}

function frequencyKHz(
  value: unknown,
  sourceUnit: "khz" | "mhz",
): number | null {
  const number = finiteNumber(value);
  if (number === null || number <= 0) return null;
  // Units are provider contracts, not safely inferable from magnitude: both
  // 472 kHz and 1296.1 MHz are valid amateur activation frequencies.
  const khz = sourceUnit === "mhz" ? number * 1_000 : number;
  return khz >= 100 && khz <= 1_500_000 ? Math.round(khz * 1000) / 1000 : null;
}

function parseSpotTime(value: unknown): Date | null {
  if (typeof value === "number") {
    const milliseconds = value < 10_000_000_000 ? value * 1_000 : value;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date : null;
  }
  const text = cleanString(value, 64);
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) return parseSpotTime(Number(text));
  // Provider timestamps without a zone are documented/displayed as UTC.
  const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    ? text
    : `${text.replace(" ", "T")}Z`;
  const date = new Date(zoned);
  return Number.isFinite(date.getTime()) ? date : null;
}

function isCurrentSpotTime(spottedAtMs: number, nowMs: number): boolean {
  const age = nowMs - spottedAtMs;
  return age >= -FUTURE_TOLERANCE_MS && age <= MAX_SPOT_AGE_MS;
}

export function isTerminalStatus(comments: string): boolean {
  return /\b(?:QRT|TEST|IGNORE)\b/i.test(comments);
}

/** The id a served spot carries: `pota-58460635`, `wwbota-M8HPI-1760116095813-B/G-0115`. */
export function activationSpotId(
  program: ActivationProgram,
  sourceSpotId: string,
): string {
  return `${program.toLowerCase()}-${sourceSpotId}`;
}

function activationKey(spot: ParsedActivationSpot): string {
  return `${spot.program}:${spot.callsign}:${spot.reference}`;
}

function locationFields(
  latitude: number | undefined,
  longitude: number | undefined,
): { latitude?: number; longitude?: number } {
  return latitude !== undefined && longitude !== undefined
    ? { latitude, longitude }
    : {};
}

export function parsePotaSpots(rows: unknown[]): ParsedActivationSpot[] {
  const spots: ParsedActivationSpot[] = [];
  for (const value of rows) {
    const row = objectRow(value);
    if (!row || row.invalid === true || row.invalid === 1) continue;
    const callsign = cleanString(row.activator, 32).toUpperCase();
    const reference = cleanString(row.reference, 32).toUpperCase();
    const spotted = parseSpotTime(row.spotTime);
    const comments = cleanString(row.comments, 240);
    if (!callsign || !reference || !spotted) continue;
    const terminal = isTerminalStatus(comments);
    const frequency = frequencyKHz(row.frequency, "khz");
    if (!terminal && frequency === null) continue;
    const grid = cleanString(row.grid6 ?? row.grid4, 8).toUpperCase();
    spots.push({
      program: "POTA",
      sourceSpotId:
        cleanString(row.spotId, 48) || `${callsign}-${spotted.getTime()}`,
      callsign,
      reference,
      referenceName: cleanString(row.name ?? row.parkName, 160),
      frequencyKHz: frequency,
      mode: cleanString(row.mode, 24).toUpperCase() || "UNKNOWN",
      comments,
      spotter: cleanString(row.spotter, 32).toUpperCase(),
      spottedAt: spotted.toISOString(),
      terminal,
      ...locationFields(
        coordinate(row.latitude, -90, 90),
        coordinate(row.longitude, -180, 180),
      ),
      ...(grid ? { grid } : {}),
    });
  }
  return spots;
}

/** Parse the documented ParksnPeaks JSON field variants defensively. */
export function parseSotaSpots(rows: unknown[]): ParsedActivationSpot[] {
  const spots: ParsedActivationSpot[] = [];
  for (const value of rows) {
    const row = objectRow(value);
    if (!row) continue;
    const callsign = cleanString(
      firstValue(row, SOTA_CALLSIGN_KEYS),
      32,
    ).toUpperCase();
    const reference = cleanString(
      firstValue(row, SOTA_REFERENCE_KEYS),
      32,
    ).toUpperCase();
    const spotted = parseSpotTime(firstValue(row, SOTA_TIME_KEYS));
    const comments = cleanString(
      firstValue(row, ["actComments", "Comments", "comments"]),
      240,
    );
    if (!callsign || !reference || !spotted) continue;
    const terminal = isTerminalStatus(comments);
    const frequency = hasOwnKey(row, "frequency_khz")
      ? frequencyKHz(row.frequency_khz, "khz")
      : frequencyKHz(firstValue(row, SOTA_FREQUENCY_KEYS), "mhz");
    if (!terminal && frequency === null) continue;
    const grid = cleanString(
      firstValue(row, ["grid", "grid6"]),
      8,
    ).toUpperCase();
    spots.push({
      program: "SOTA",
      sourceSpotId:
        cleanString(firstValue(row, ["actID", "id", "spotId"]), 48) ||
        `${callsign}-${spotted.getTime()}`,
      callsign,
      reference,
      referenceName: cleanString(
        firstValue(row, [
          "actLocation",
          "Location",
          "summitDetails",
          "reference_name",
        ]),
        160,
      ),
      frequencyKHz: frequency,
      mode:
        cleanString(
          firstValue(row, ["actMode", "MODE", "mode"]),
          24,
        ).toUpperCase() || "UNKNOWN",
      comments,
      spotter: cleanString(
        firstValue(row, ["actSpoter", "spotter", "poster"]),
        32,
      ).toUpperCase(),
      spottedAt: spotted.toISOString(),
      terminal,
      ...locationFields(
        coordinate(firstValue(row, ["Latitude", "latitude", "lat"]), -90, 90),
        coordinate(
          firstValue(row, ["Longitude", "longitude", "lon"]),
          -180,
          180,
        ),
      ),
      ...(grid ? { grid } : {}),
    });
  }
  return spots;
}

export function parseWwffSpots(rows: unknown[]): ParsedActivationSpot[] {
  const spots: ParsedActivationSpot[] = [];
  for (const value of rows) {
    const row = objectRow(value);
    if (!row) continue;
    const callsign = cleanString(row.activator, 32).toUpperCase();
    const reference = cleanString(row.reference, 32).toUpperCase();
    const spotted = parseSpotTime(row.spot_time ?? row.spot_time_formatted);
    const comments = cleanString(row.remarks, 240);
    if (!callsign || !reference || !spotted) continue;
    const terminal = isTerminalStatus(comments);
    const frequency = frequencyKHz(row.frequency_khz, "khz");
    if (!terminal && frequency === null) continue;
    spots.push({
      program: "WWFF",
      sourceSpotId:
        cleanString(row.id, 48) || `${callsign}-${spotted.getTime()}`,
      callsign,
      reference,
      referenceName: cleanString(row.reference_name, 160),
      frequencyKHz: frequency,
      mode: cleanString(row.mode, 24).toUpperCase() || "UNKNOWN",
      comments,
      spotter: cleanString(row.spotter, 32).toUpperCase(),
      spottedAt: spotted.toISOString(),
      terminal,
      ...locationFields(
        coordinate(row.latitude, -90, 90),
        coordinate(row.longitude, -180, 180),
      ),
    });
  }
  return spots;
}

/**
 * Published WWBOTA SpotPublic schema: MHz, per-reference locations, typed
 * QRT. Only `type: "QRT"` ends an activation here; a QRT in a Live row's
 * comment does not. One spot per bunker reference.
 */
export function parseWwbotaSpots(rows: unknown[]): ParsedActivationSpot[] {
  const spots: ParsedActivationSpot[] = [];
  for (const value of rows) {
    const row = objectRow(value);
    if (!row || !Array.isArray(row.references)) continue;
    const callsign = cleanString(row.call, 32).toUpperCase();
    const time = parseSpotTime(row.time);
    const type = cleanString(row.type, 12) || "Live";
    if (!callsign || !time || (type !== "Live" && type !== "QRT")) continue;
    const terminal = type === "QRT";
    const frequency = frequencyKHz(row.freq, "mhz");
    if (!terminal && frequency === null) continue;
    for (const value of row.references) {
      const bunker = objectRow(value);
      if (!bunker) continue;
      const reference = cleanString(bunker.reference, 32).toUpperCase();
      if (!/^B\/[A-Z0-9]+-\d{4}$/.test(reference)) continue;
      const grid = cleanString(bunker.locator, 8).toUpperCase();
      spots.push({
        program: "WWBOTA",
        sourceSpotId: `${cleanString(row.id, 48) || `${callsign}-${time.getTime()}`}-${reference}`,
        callsign,
        reference,
        referenceName: cleanString(bunker.name, 160),
        frequencyKHz: frequency,
        mode: cleanString(row.mode, 24).toUpperCase() || "UNKNOWN",
        comments: cleanString(row.comment, 240),
        spotter: cleanString(row.spotter, 32).toUpperCase(),
        spottedAt: time.toISOString(),
        terminal,
        ...locationFields(
          coordinate(bunker.lat, -90, 90),
          coordinate(bunker.long, -180, 180),
        ),
        ...(grid ? { grid } : {}),
      });
    }
  }
  return spots;
}

export const ACTIVATION_FEEDS: readonly ActivationFeed[] = [
  {
    program: "POTA",
    source: "Parks on the Air",
    sourceUrl: "https://pota.app/",
    feedUrl: "https://api.pota.app/spot/activator",
    matchesRow: matchesPotaRow,
    parse: parsePotaSpots,
  },
  {
    program: "SOTA",
    source: "ParksnPeaks syndication",
    sourceUrl: "https://www.parksnpeaks.org/",
    feedUrl: "https://www.parksnpeaks.org/api/SOTA",
    matchesRow: matchesSotaRow,
    parse: parseSotaSpots,
  },
  {
    program: "WWFF",
    source: "WWFF Spotline",
    sourceUrl: "https://spots.wwff.co/",
    feedUrl: "https://spots.wwff.co/static/spots.json",
    matchesRow: matchesWwffRow,
    parse: parseWwffSpots,
  },
  {
    program: "WWBOTA",
    source: "Worldwide Bunkers on the Air",
    sourceUrl: "https://wwbota.net/",
    feedUrl: "https://api.wwbota.net/spots/?age=2",
    matchesRow: matchesWwbotaRow,
    parse: parseWwbotaSpots,
  },
] as const;

/**
 * Orders spots oldest first, ties by sourceSpotId, so "the later row wins a
 * tie" means the same row whatever order a feed or the store returned them in.
 */
function chronological(
  left: ParsedActivationSpot,
  right: ParsedActivationSpot,
): number {
  return (
    left.spottedAt.localeCompare(right.spottedAt) ||
    compareText(left.sourceSpotId, right.sourceSpotId)
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function currentSpot(spot: ParsedActivationSpot): CurrentActivationSpot | null {
  if (spot.terminal || spot.frequencyKHz === null) return null;
  return {
    id: activationSpotId(spot.program, spot.sourceSpotId),
    program: spot.program,
    callsign: spot.callsign,
    reference: spot.reference,
    referenceName: spot.referenceName,
    frequencyKHz: spot.frequencyKHz,
    mode: spot.mode,
    comments: spot.comments,
    spotter: spot.spotter,
    spottedAt: spot.spottedAt,
    ...locationFields(spot.latitude, spot.longitude),
    ...(spot.grid ? { grid: spot.grid } : {}),
    ...(spot.expiresAt ? { expiresAt: spot.expiresAt } : {}),
    ...(spot.originSource ? { originSource: spot.originSource } : {}),
    ...(spot.originLabel ? { originLabel: spot.originLabel } : {}),
  };
}

/** One programme's current spots: newest per activation, at most 100. */
function finishProgramme(
  spots: readonly ParsedActivationSpot[],
): CurrentActivationSpot[] {
  const newestByKey = new Map<string, ParsedActivationSpot>();
  const ordered = [...spots].sort(chronological);
  for (const spot of ordered.filter((candidate) => !candidate.terminal)) {
    newestByKey.set(activationKey(spot), spot);
  }
  // Status rows participate in newest-first selection, and win a tie with a
  // live spot. Filtering them before deduplication would resurrect an older
  // spot after an activator went QRT.
  for (const terminal of ordered.filter((candidate) => candidate.terminal)) {
    const key = activationKey(terminal);
    const previous = newestByKey.get(key);
    if (!previous || previous.spottedAt <= terminal.spottedAt) {
      newestByKey.set(key, terminal);
    }
  }
  return [...newestByKey.values()]
    .sort((left, right) => chronological(right, left))
    .flatMap((spot) => {
      const current = currentSpot(spot);
      return current ? [current] : [];
    })
    .slice(0, MAX_ROWS_PER_SOURCE);
}

/**
 * The spots a client sees at `nowMs`: within the freshness window (2 h back,
 * 5 min ahead), a spot that names an expiry only before it, newest per
 * activation with status rows suppressing older live spots, at most 100 per
 * programme, newest first (ties by id).
 */
export function selectCurrentSpots(
  spots: readonly ParsedActivationSpot[],
  nowMs: number,
): CurrentActivationSpot[] {
  const byProgramme = new Map<ActivationProgram, ParsedActivationSpot[]>();
  for (const spot of spots) {
    if (!isCurrentSpotTime(Date.parse(spot.spottedAt), nowMs)) continue;
    if (
      !spot.terminal &&
      spot.expiresAt !== undefined &&
      Date.parse(spot.expiresAt) <= nowMs
    ) {
      continue;
    }
    const programme = byProgramme.get(spot.program) ?? [];
    programme.push(spot);
    byProgramme.set(spot.program, programme);
  }
  return [...byProgramme.values()]
    .flatMap(finishProgramme)
    .sort(
      (left, right) =>
        right.spottedAt.localeCompare(left.spottedAt) ||
        compareText(left.id, right.id),
    );
}

class ActivationFeedTooLargeError extends Error {}

async function readCappedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new ActivationFeedTooLargeError();
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError("Activation feed has no JSON body");
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new ActivationFeedTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * Fetch and parse one feed. `invalid`: a body that is not JSON, too large,
 * not a list, or non-empty with no row the feed recognises.
 * `unavailable`: no answer, or an HTTP error.
 */
export async function fetchActivationFeed(
  feed: ActivationFeed,
  userAgent: string,
): Promise<ActivationFeedResult> {
  try {
    const response = await fetch(feed.feedUrl, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "application/json", "User-Agent": userAgent },
    });
    if (!response.ok) throw new Error(`upstream ${response.status}`);
    const payload = await readCappedJson(response);
    if (!Array.isArray(payload)) return { status: "invalid", spots: [] };
    if (payload.length > 0 && !payload.some(feed.matchesRow)) {
      return { status: "invalid", spots: [] };
    }
    return { status: "ok", spots: feed.parse(payload) };
  } catch (error) {
    return {
      status:
        error instanceof SyntaxError ||
        error instanceof ActivationFeedTooLargeError
          ? "invalid"
          : "unavailable",
      spots: [],
    };
  }
}
