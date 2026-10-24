/**
 * Announced DX operations (NG3K ADXO) for the DXpeditions card and the
 * HamClock wall tile and report (#4028).
 *
 * The collector's `dxpeditions` job reads NG3K's page every 30 min into
 * dxpeditions. This handler reads the operations its latest successful read
 * listed (dxpeditions_live) that have not ended, in the order the
 * per-request scraper served them: by start date, then page order.
 *
 * One read of the feed status, then one bounded read of the operations. The
 * page is read for this request instead when the store's last successful
 * read is older than STALE_AFTER_SECONDS (the collector stopped, or NG3K has
 * been down or unreadable for three polls) or a store read fails; the
 * response then says why in `fallback`, and `observedAt` is null.
 *
 * Parsing is shared with the collector (collector/src/lib/dxpeditions.ts).
 */

import { applyRateLimit } from "../rateLimit.js";
import {
  spotCacheHeaders,
  spotJsonResponse,
  spotOptionsResponse,
  type SpotCachePolicy,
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
  DXPEDITION_SOURCE,
  MAX_DXPEDITIONS_PER_POLL,
  fetchAdxoPage,
  filterAndSortDxpeditions,
  parseAdxoHtml,
} from "../../../collector/src/lib/dxpeditions.js";
import type {
  DxpeditionEntry,
  DxpeditionsFallbackReason,
  DxpeditionsResponse,
  DxpeditionsStatus,
} from "../../../src/types/dxpeditions.js";

/** Three missed collector polls (it reads the page every 30 min). */
export const STALE_AFTER_SECONDS = 90 * 60;
// Above the anon role's real statement_timeout (#1642), as in bandLadder.ts:
// a genuine 57014 reaches this handler as an upstream error instead of racing
// a client-side abort. Every read gets its own budget.
const READ_TIMEOUT_MS = ANON_STATEMENT_TIMEOUT_MS + 2_000;
const STATUS_BYTE_LIMIT = 4 * 1024;
// The recorded page's operations average 330 bytes stored (info text is the
// bulk); the cap allows 2 kB each at a full read.
const ROW_BYTE_LIMIT = 2_000_000;
const COLUMNS =
  "callsign,entity,start_date,end_date,bands,modes,qsl_info,info,page_position";
const USER_AGENT = "Propulse/1.0 (Ham Radio Dashboard)";
const FEED = "ng3k-adxo";
const FEED_STATUSES = new Set<string>([
  "ok",
  "unavailable",
  "too_large",
  "drift",
]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A store answer is shared for at most one collector interval (30 min) and
 * revalidated for at most another, both cut to the time left before the store
 * goes stale. An answer that read the page itself and found operations is
 * kept one collector interval too, so while the store cannot answer NG3K is
 * read no more often per CDN region than the collector reads it. One that
 * found none (NG3K down, oversized or empty) is kept 5 min, as the
 * per-request scraper's degraded answers were.
 */
const CACHE_POLICY: SpotCachePolicy = {
  maxAgeSeconds: 30 * 60,
  revalidateSeconds: 30 * 60,
  degradedCacheControl: "s-maxage=300, stale-while-revalidate=600",
};
const DIRECT_OK_CACHE_CONTROL = "s-maxage=1800, stale-while-revalidate=1800";

interface FeedStatusRow {
  status: string;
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

interface Fallback {
  reason: DxpeditionsFallbackReason;
  upstreamStatus: number | null;
}

type StorageConfig = { baseUrl: string; anonKey: string };

function isoTime(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function parseFeedStatusRow(value: unknown): FeedStatusRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const checkedAt = isoTime(row.checked_at);
  const lastSuccessAt = isoTime(row.last_success_at);
  if (
    row.feed !== FEED ||
    typeof row.status !== "string" ||
    !FEED_STATUSES.has(row.status) ||
    checkedAt === null ||
    (row.last_success_at != null && lastSuccessAt === null)
  ) {
    return null;
  }
  return { status: row.status, checkedAt, lastSuccessAt };
}

/** A stored dxpeditions row back into the response's entry shape. */
export function parseStoredDxpedition(value: unknown): DxpeditionEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (
    typeof row.callsign !== "string" ||
    row.callsign === "" ||
    typeof row.entity !== "string" ||
    row.entity === "" ||
    typeof row.start_date !== "string" ||
    !ISO_DATE_RE.test(row.start_date) ||
    typeof row.end_date !== "string" ||
    !ISO_DATE_RE.test(row.end_date)
  ) {
    return null;
  }
  return {
    callsign: row.callsign,
    entity: row.entity,
    startDate: row.start_date,
    endDate: row.end_date,
    bands: text(row.bands),
    modes: text(row.modes),
    qslInfo: text(row.qsl_info),
    info: text(row.info),
    source: DXPEDITION_SOURCE,
  };
}

async function readTable(
  storage: StorageConfig,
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

async function readFeedStatus(
  storage: StorageConfig,
): Promise<FeedStatusRow | null> {
  const rows = await readTable(
    storage,
    "dxpedition_feed_status",
    new URLSearchParams({
      select: "feed,status,checked_at,last_success_at",
      feed: `eq.${FEED}`,
    }),
    STATUS_BYTE_LIMIT,
  );
  for (const value of rows) {
    const row = parseFeedStatusRow(value);
    if (row) return row;
  }
  return null;
}

/**
 * The operations of the latest successful read that end today or later,
 * by start date then page order, bounded in rows and bytes. Read after the
 * status: the collector moves the status only after writing its rows.
 */
async function readOperations(
  storage: StorageConfig,
  todayIso: string,
): Promise<DxpeditionEntry[]> {
  const rows = await readTable(
    storage,
    "dxpeditions_live",
    new URLSearchParams({
      select: COLUMNS,
      end_date: `gte.${todayIso}`,
      order: "start_date.asc,page_position.asc,callsign.asc",
      limit: String(MAX_DXPEDITIONS_PER_POLL),
    }),
    ROW_BYTE_LIMIT,
  );
  return rows
    .map(parseStoredDxpedition)
    .filter((entry): entry is DxpeditionEntry => entry !== null);
}

type StoreAnswer =
  | { kind: "store"; observedAt: string; dxpeditions: DxpeditionEntry[] }
  | { kind: "fallback"; fallback: Fallback };

function readFailure(error: unknown): Fallback {
  return error instanceof StoreReadError
    ? { reason: error.reason, upstreamStatus: error.upstreamStatus }
    : { reason: "network_error", upstreamStatus: null };
}

async function readStore(nowMs: number, todayIso: string): Promise<StoreAnswer> {
  const storage = configuredStorage();
  if (!storage) {
    return {
      kind: "fallback",
      fallback: { reason: "configuration_missing", upstreamStatus: null },
    };
  }
  try {
    const status = await readFeedStatus(storage);
    const lastSuccessMs = status?.lastSuccessAt
      ? Date.parse(status.lastSuccessAt)
      : Number.NaN;
    if (
      !status?.lastSuccessAt ||
      !(lastSuccessMs >= nowMs - STALE_AFTER_SECONDS * 1_000)
    ) {
      return {
        kind: "fallback",
        fallback: { reason: "stale", upstreamStatus: null },
      };
    }
    return {
      kind: "store",
      observedAt: status.lastSuccessAt,
      dxpeditions: await readOperations(storage, todayIso),
    };
  } catch (error) {
    return { kind: "fallback", fallback: readFailure(error) };
  }
}

/** The per-request scraper's answer: read the page now. */
async function scrapeDirect(
  todayIso: string,
): Promise<{ status: DxpeditionsStatus; dxpeditions: DxpeditionEntry[] }> {
  const page = await fetchAdxoPage(USER_AGENT);
  if (page.status === "too_large") return { status: "too_large", dxpeditions: [] };
  if (page.status !== "ok") {
    console.error(
      `DXpeditions fetch failed: ${page.httpStatus === null ? "no answer" : `HTTP ${page.httpStatus}`}`,
    );
    return { status: "unreachable", dxpeditions: [] };
  }
  const dxpeditions = filterAndSortDxpeditions(parseAdxoHtml(page.html), todayIso);
  return dxpeditions.length === 0
    ? { status: "empty", dxpeditions: [] }
    : { status: "ok", dxpeditions };
}

export async function handleDxDxpeditions(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return spotOptionsResponse();
  if (request.method !== "GET") {
    return spotJsonResponse({ error: "Method not allowed" }, 405, {
      Allow: "GET, OPTIONS",
      "Cache-Control": "no-store",
    });
  }

  const limited = applyRateLimit(request, "dx/dxpeditions", 6, 600);
  if (limited) return limited;

  const nowMs = Date.now();
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const stored = await readStore(nowMs, todayIso);

  let body: DxpeditionsResponse;
  let storeStatus: SpotStoreStatus;
  let failure: Fallback | null = null;
  if (stored.kind === "store") {
    body = {
      status: stored.dxpeditions.length === 0 ? "empty" : "ok",
      dxpeditions: stored.dxpeditions,
      observedAt: stored.observedAt,
      staleAfterSeconds: STALE_AFTER_SECONDS,
      fallback: null,
    };
    storeStatus = "ok";
  } else {
    const direct = await scrapeDirect(todayIso);
    body = {
      ...direct,
      observedAt: null,
      staleAfterSeconds: STALE_AFTER_SECONDS,
      fallback: { reason: stored.fallback.reason },
    };
    if (stored.fallback.reason === "stale") {
      storeStatus = "stale";
    } else {
      storeStatus = "unavailable";
      failure = stored.fallback;
    }
  }

  const headers = spotCacheHeaders(
    {
      status: storeStatus,
      observedAt: body.observedAt ?? null,
      fetchedAt: new Date().toISOString(),
      staleAfterSeconds: STALE_AFTER_SECONDS,
      failureReason:
        failure && failure.reason !== "stale" ? failure.reason : null,
      upstreamStatus: failure?.upstreamStatus ?? null,
    },
    CACHE_POLICY,
  );
  if (stored.kind === "fallback" && body.status === "ok") {
    headers["Cache-Control"] = DIRECT_OK_CACHE_CONTROL;
  }
  return spotJsonResponse(body, 200, headers);
}
