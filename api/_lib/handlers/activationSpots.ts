/**
 * Live activation spots for HamClock, the activations tile and map layer
 * (#4027): POTA, SOTA (ParksnPeaks syndication), WWFF and WWBOTA. CANParks
 * was retired (#4091).
 *
 * The collector's `activations` job polls every feed each minute into
 * activation_spots. This handler reads the rows each feed's latest
 * successful poll carried (activation_spots_live) and applies the same
 * selection the per-request fetcher did (collector/src/lib/activationSpots.ts):
 * the 2 h freshness rule, QRT/TEST/IGNORE suppression, a spot's own expiry and
 * the per-programme cap.
 *
 * One read of the feed statuses, then one bounded read per programme, so a
 * programme with too many rows or bytes, or whose read fails, affects that
 * programme alone. A programme is fetched from its provider for this request
 * instead when its last poll is older than STALE_AFTER_SECONDS (the collector
 * stopped) or its read failed, and every programme is when the statuses cannot
 * be read; the response names each such programme and why in `fallback`, and
 * each source's `servedFrom` says where its spots came from.
 */

import { applyRateLimit } from "../rateLimit.js";
import {
  spotCacheHeaders,
  spotJsonResponse,
  spotOptionsResponse,
} from "../spotResponse.js";
import {
  configuredStorage,
  readBoundedJson,
  type SpotStoreFailureReason,
  type SpotStoreStatus,
} from "../spotStore.js";
import { isErrorNamed } from "../runtimeError.js";
import { ANON_STATEMENT_TIMEOUT_MS } from "../../../src/lib/postgrestTimeoutBudget.js";
import {
  ACTIVATION_FEEDS,
  FUTURE_TOLERANCE_MS,
  MAX_ROWS_PER_FEED_POLL,
  MAX_SPOT_AGE_MS,
  fetchActivationFeed,
  selectCurrentSpots,
  type ActivationFeed,
  type ActivationFeedStatus,
  type ParsedActivationSpot,
} from "../../../collector/src/lib/activationSpots.js";
import type {
  ActivationFallback,
  ActivationFallbackReason,
  ActivationFeedSource,
  ActivationProgram,
  ActivationSourceStatus,
  ActivationSpot,
  ActivationSpotsResponse,
} from "../../../src/types/activationSpots.js";

/** Three missed collector polls (it polls each minute). */
export const STALE_AFTER_SECONDS = 180;
// Above the anon role's real statement_timeout (#1642), as in bandLadder.ts:
// a genuine 57014 reaches this handler as an upstream error instead of racing
// a client-side abort. Every read gets its own budget.
const READ_TIMEOUT_MS = ANON_STATEMENT_TIMEOUT_MS + 2_000;
const STATUS_BYTE_LIMIT = 16 * 1024;
// One programme's read: the newest MAX_ROWS_PER_FEED_POLL rows of its latest
// poll in the freshness window, the bound the collector stores per poll. The
// rows past it are the oldest, which can never suppress a newer spot. A
// stored row is about 450 bytes (the recording's served spots average 300);
// the byte cap allows 1.5 kB a row at a full read.
const SPOT_BYTE_LIMIT = 1_500_000;
const SPOT_COLUMNS =
  "program,source_spot_id,callsign,reference,reference_name,frequency_khz,mode,spotter,comment,spot_time,qrt,grid,latitude,longitude,expires_at,origin_source,origin_label";
const USER_AGENT = "Propulse/1.0 (read-only activation feed)";

const PROGRAMS = new Set<string>(ACTIVATION_FEEDS.map((feed) => feed.program));
const FEED_STATUSES = new Set<string>(["ok", "unavailable", "invalid"]);

interface FeedStatusRow {
  program: ActivationProgram;
  status: ActivationFeedStatus;
  checkedAt: string;
  lastSuccessAt: string | null;
}

class StoreReadError extends Error {
  constructor(
    readonly reason: SpotStoreFailureReason,
    readonly upstreamStatus: number | null = null,
  ) {
    super(reason);
  }
}

/** Why one programme was fetched directly. */
interface Fallback {
  reason: ActivationFallbackReason;
  upstreamStatus: number | null;
}

/** A fallback caused by a store read failing, not by a stale poll. */
interface ReadFailure extends Fallback {
  reason: SpotStoreFailureReason;
}

const STALE: Fallback = { reason: "stale", upstreamStatus: null };

function readFailure(error: unknown): ReadFailure {
  return error instanceof StoreReadError
    ? { reason: error.reason, upstreamStatus: error.upstreamStatus }
    : { reason: "network_error", upstreamStatus: null };
}

function isReadFailure(fallback: Fallback): fallback is ReadFailure {
  return fallback.reason !== "stale";
}

interface ProgrammeResult {
  feed: ActivationFeed;
  status: ActivationSourceStatus;
  spots: ParsedActivationSpot[];
  checkedAt: string;
  fetchedAt: string | null;
  servedFrom: "store" | "direct";
  /** Why a direct answer was fetched; null when served from the store. */
  fallback: Fallback | null;
}

function isoTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function finiteOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function parseFeedStatusRow(value: unknown): FeedStatusRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const checkedAt = isoTime(row.checked_at);
  const lastSuccessAt = isoTime(row.last_success_at);
  if (
    typeof row.program !== "string" ||
    !PROGRAMS.has(row.program) ||
    typeof row.status !== "string" ||
    !FEED_STATUSES.has(row.status) ||
    checkedAt === null ||
    (row.last_success_at != null && lastSuccessAt === null)
  ) {
    return null;
  }
  return {
    program: row.program as ActivationProgram,
    status: row.status as ActivationFeedStatus,
    checkedAt,
    lastSuccessAt,
  };
}

/** A stored activation_spots row back into the shared parser's shape. */
export function parseStoredSpot(value: unknown): ParsedActivationSpot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const spottedAt = isoTime(row.spot_time);
  const frequency = finiteOrUndefined(row.frequency_khz) ?? null;
  if (
    typeof row.program !== "string" ||
    !PROGRAMS.has(row.program) ||
    typeof row.source_spot_id !== "string" ||
    row.source_spot_id === "" ||
    typeof row.callsign !== "string" ||
    row.callsign === "" ||
    typeof row.reference !== "string" ||
    row.reference === "" ||
    typeof row.mode !== "string" ||
    typeof row.qrt !== "boolean" ||
    spottedAt === null ||
    (frequency === null && !row.qrt)
  ) {
    return null;
  }
  const latitude = finiteOrUndefined(row.latitude);
  const longitude = finiteOrUndefined(row.longitude);
  const grid = optionalText(row.grid);
  const expiresAt = isoTime(row.expires_at);
  const originSource = optionalText(row.origin_source);
  const originLabel = optionalText(row.origin_label);
  return {
    program: row.program as ActivationProgram,
    sourceSpotId: row.source_spot_id,
    callsign: row.callsign,
    reference: row.reference,
    referenceName:
      typeof row.reference_name === "string" ? row.reference_name : "",
    frequencyKHz: frequency,
    mode: row.mode,
    comments: typeof row.comment === "string" ? row.comment : "",
    spotter: typeof row.spotter === "string" ? row.spotter : "",
    spottedAt,
    terminal: row.qrt,
    ...(latitude !== undefined && longitude !== undefined
      ? { latitude, longitude }
      : {}),
    ...(grid ? { grid } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(originSource ? { originSource } : {}),
    ...(originLabel ? { originLabel } : {}),
  };
}

async function readTable(
  storage: { baseUrl: string; anonKey: string },
  path: string,
  query: URLSearchParams,
  byteLimit: number,
): Promise<unknown[]> {
  const controller = new AbortController();
  // Live through the body read, not just until the headers (#1642 round 3).
  const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
  try {
    const response = await fetch(`${storage.baseUrl}/rest/v1/${path}?${query}`, {
      headers: {
        Accept: "application/json",
        apikey: storage.anonKey,
        Authorization: `Bearer ${storage.anonKey}`,
      },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new StoreReadError("upstream_http", response.status);
    }
    const payload = await readBoundedJson(response, byteLimit);
    if (!Array.isArray(payload)) throw new StoreReadError("invalid_payload");
    return payload;
  } catch (error) {
    if (error instanceof StoreReadError) throw error;
    throw new StoreReadError(
      error instanceof RangeError
        ? "response_too_large"
        : error instanceof SyntaxError
          ? "invalid_payload"
          : isErrorNamed(error, "AbortError", "TimeoutError")
            ? "timeout"
            : "network_error",
    );
  } finally {
    clearTimeout(timer);
  }
}

function isFresh(status: FeedStatusRow | undefined, nowMs: number): boolean {
  return (
    status !== undefined &&
    Date.parse(status.checkedAt) >= nowMs - STALE_AFTER_SECONDS * 1_000
  );
}

/** Every feed's latest poll, by programme. */
async function readStatuses(storage: {
  baseUrl: string;
  anonKey: string;
}): Promise<Map<ActivationProgram, FeedStatusRow>> {
  const rows = await readTable(
    storage,
    "activation_feed_status",
    new URLSearchParams({
      select: "program,status,checked_at,last_success_at",
    }),
    STATUS_BYTE_LIMIT,
  );
  const statuses = new Map<ActivationProgram, FeedStatusRow>();
  for (const value of rows) {
    const row = parseFeedStatusRow(value);
    if (row) statuses.set(row.program, row);
  }
  return statuses;
}

/**
 * One programme's rows from its latest poll within the freshness window
 * (2 h back, 5 min ahead), newest first, bounded in rows and bytes. Read
 * after the statuses: the collector moves a status only after writing its
 * rows, so the rows are never older than the status read.
 */
async function readProgrammeSpots(
  storage: { baseUrl: string; anonKey: string },
  program: ActivationProgram,
  nowMs: number,
): Promise<ParsedActivationSpot[]> {
  const query = new URLSearchParams({
    select: SPOT_COLUMNS,
    program: `eq.${program}`,
  });
  query.append(
    "spot_time",
    `gte.${new Date(nowMs - MAX_SPOT_AGE_MS).toISOString()}`,
  );
  query.append(
    "spot_time",
    `lte.${new Date(nowMs + FUTURE_TOLERANCE_MS).toISOString()}`,
  );
  query.set("order", "spot_time.desc");
  query.set("limit", String(MAX_ROWS_PER_FEED_POLL));
  const rows = await readTable(
    storage,
    "activation_spots_live",
    query,
    SPOT_BYTE_LIMIT,
  );
  return rows
    .map(parseStoredSpot)
    .filter(
      (spot): spot is ParsedActivationSpot =>
        spot !== null && spot.program === program,
    );
}

async function fetchDirect(
  feed: ActivationFeed,
  fallback: Fallback,
): Promise<ProgrammeResult> {
  const result = await fetchActivationFeed(feed, USER_AGENT);
  const checkedAt = new Date().toISOString();
  return {
    feed,
    status: result.status,
    spots: result.spots,
    checkedAt,
    fetchedAt: result.status === "ok" ? checkedAt : null,
    servedFrom: "direct",
    fallback,
  };
}

function fromStore(
  feed: ActivationFeed,
  status: FeedStatusRow,
  spots: ParsedActivationSpot[],
): ProgrammeResult {
  const ok = status.status === "ok";
  return {
    feed,
    status: status.status,
    spots,
    checkedAt: status.checkedAt,
    fetchedAt: ok ? status.lastSuccessAt : null,
    servedFrom: "store",
    fallback: null,
  };
}

/**
 * One programme's answer: its stored rows when its latest poll is fresh;
 * nothing, from the store, when that poll failed (as a failed fetch served
 * nothing); otherwise a direct fetch, which is also the answer when its own
 * read fails, so that failure reaches no other programme.
 */
async function answerProgramme(
  feed: ActivationFeed,
  storage: { baseUrl: string; anonKey: string },
  statuses: Map<ActivationProgram, FeedStatusRow>,
  nowMs: number,
): Promise<ProgrammeResult> {
  const status = statuses.get(feed.program);
  if (!status || !isFresh(status, nowMs)) {
    return fetchDirect(feed, STALE);
  }
  if (status.status !== "ok") return fromStore(feed, status, []);
  let spots: ParsedActivationSpot[];
  try {
    spots = await readProgrammeSpots(storage, feed.program, nowMs);
  } catch (error) {
    return fetchDirect(feed, readFailure(error));
  }
  return fromStore(feed, status, spots);
}

export async function handleActivationSpots(
  request: Request,
): Promise<Response> {
  if (request.method === "OPTIONS") return spotOptionsResponse();
  if (request.method !== "GET") {
    return spotJsonResponse({ error: "Method not allowed" }, 405, {
      Allow: "GET, OPTIONS",
      "Cache-Control": "no-store",
    });
  }

  const limited = applyRateLimit(request, "activation/spots", 12, 60);
  if (limited) return limited;

  const nowMs = Date.now();
  const storage = configuredStorage();
  let answer: (feed: ActivationFeed) => Promise<ProgrammeResult>;
  if (!storage) {
    const failure = readFailure(new StoreReadError("configuration_missing"));
    answer = (feed) => fetchDirect(feed, failure);
  } else {
    try {
      const statuses = await readStatuses(storage);
      answer = (feed) => answerProgramme(feed, storage, statuses, nowMs);
    } catch (error) {
      const failure = readFailure(error);
      answer = (feed) => fetchDirect(feed, failure);
    }
  }
  const results = await Promise.all(ACTIVATION_FEEDS.map(answer));

  // One selection over every programme, at the moment the last direct fetch
  // finished, as the per-request fetcher normalized each feed after its fetch.
  const spots: ActivationSpot[] = selectCurrentSpots(
    results.flatMap((result) => result.spots),
    Date.now(),
  );
  const counts = new Map<ActivationProgram, number>();
  for (const spot of spots) {
    counts.set(spot.program, (counts.get(spot.program) ?? 0) + 1);
  }
  const sources: ActivationFeedSource[] = results.map((result) => ({
    program: result.feed.program,
    status: result.status,
    source: result.feed.source,
    sourceUrl: result.feed.sourceUrl,
    count: counts.get(result.feed.program) ?? 0,
    checkedAt: result.checkedAt,
    fetchedAt: result.fetchedAt,
    servedFrom: result.servedFrom,
  }));

  const fallbacks: ActivationFallback[] = results.flatMap((result) =>
    result.fallback
      ? [{ program: result.feed.program, reason: result.fallback.reason }]
      : [],
  );
  // The response as a whole: stale when every direct answer stood in for a
  // stale programme, unavailable (with the first read failure's reason) when
  // any stood in for a store read that failed.
  const failure =
    results
      .map((result) => result.fallback)
      .filter((fallback): fallback is Fallback => fallback !== null)
      .find(isReadFailure) ?? null;
  const storeChecks = results
    .filter((result) => result.servedFrom === "store")
    .map((result) => result.checkedAt)
    .sort();
  const observedAt = storeChecks[0] ?? null;
  const fetchedAt = new Date().toISOString();
  const status: SpotStoreStatus =
    fallbacks.length === 0 ? "ok" : failure ? "unavailable" : "stale";

  const body: ActivationSpotsResponse = {
    fetchedAt,
    spots,
    sources,
    observedAt,
    staleAfterSeconds: STALE_AFTER_SECONDS,
    fallback: fallbacks.length === 0 ? null : fallbacks,
  };
  return spotJsonResponse(
    body,
    200,
    spotCacheHeaders({
      status,
      observedAt,
      fetchedAt,
      staleAfterSeconds: STALE_AFTER_SECONDS,
      failureReason: failure?.reason ?? null,
      upstreamStatus: failure?.upstreamStatus ?? null,
    }),
  );
}
