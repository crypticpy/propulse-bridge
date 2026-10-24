import { applyRateLimit } from "../rateLimit.js";
import { spotJsonResponse, spotOptionsResponse } from "../spotResponse.js";
import { configuredStorage, readBoundedJson } from "../spotStore.js";
import { isErrorNamed } from "../runtimeError.js";
import { ANON_STATEMENT_TIMEOUT_MS } from "../../../src/lib/postgrestTimeoutBudget.js";

const PAGE_SIZE = 1000;
const MAX_PAGES = 16;
const RESPONSE_BYTE_LIMIT = 256 * 1024;
const HOUR_MS = 3_600_000;
// Above the anon role's real statement_timeout (#1642 round 2, item 3): each
// individual outgoing request below (every readTable page fetch, every
// guard() call) gets its OWN fresh AbortController set to this budget,
// rather than sharing one handler-wide timer. A shared timer meant a slow
// early request could leave a later one with less than its own 3s server
// ceiling — a genuine 57014 from that later request would then race a
// client-side abort that had nothing to do with its own elapsed time. The
// overall worst case across every per-request budget below is still bounded
// by a separate handler-wide deadline — see HANDLER_DEADLINE_MS below,
// combined into every per-request signal by withOwnTimeout().
const CLIENT_TIMEOUT_MS = ANON_STATEMENT_TIMEOUT_MS + 2_000;
// Overall handler deadline (#1642 round 3, item 2). Giving every individual
// request its own CLIENT_TIMEOUT_MS budget (item 3 above) fixed a later
// request inheriting a shortened budget, but removed the only thing bounding
// the worst case: up to MAX_PAGES pages on two tables plus two guard() calls
// is as many as 34 requests, and 34 x 5s would leave the caller waiting on a
// platform timeout (Vercel's bare 504: no CORS header, no Cache-Control)
// instead of our JSON 502. The 20s bound was set under the Edge runtime's 25s
// response-start limit; the handler runs on Node now (#4149) and keeps it.
const HANDLER_DEADLINE_MS = 20_000;
const CONTINENTS = new Set(["NA", "SA", "EU", "AF", "AS", "OC", "AN"]);

export interface HeatmapBaselineRow {
  band: string;
  continent: string;
  hour_of_day: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
  sample_count: number;
  computed_at: string;
}

export interface RegionalHourRow {
  band: string;
  continent: string;
  hour_utc: string;
  spot_count: number;
}

function regionalIdentity(row: Record<string, unknown>): boolean {
  return typeof row.band === "string" && row.band.trim().length > 0 &&
    typeof row.continent === "string" && CONTINENTS.has(row.continent);
}

export function parseHeatmapBaselineRow(value: unknown): HeatmapBaselineRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!regionalIdentity(row) ||
    typeof row.hour_of_day !== "number" || !Number.isInteger(row.hour_of_day) ||
    row.hour_of_day < 0 || row.hour_of_day > 23 ||
    typeof row.sample_count !== "number" || !Number.isInteger(row.sample_count) ||
    row.sample_count < 0 || typeof row.computed_at !== "string" ||
    !Number.isFinite(Date.parse(row.computed_at))) return null;
  for (const key of ["p25", "p50", "p75", "p95"] as const) {
    if (typeof row[key] !== "number" || !Number.isFinite(row[key]) || row[key] < 0) return null;
  }
  return {
    band: row.band as string, continent: row.continent as string,
    hour_of_day: row.hour_of_day, p25: row.p25 as number, p50: row.p50 as number,
    p75: row.p75 as number, p95: row.p95 as number,
    sample_count: row.sample_count, computed_at: row.computed_at,
  };
}

export function parseRegionalHourRow(value: unknown, hourUtc: string): RegionalHourRow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (!regionalIdentity(row) || typeof row.hour_utc !== "string" ||
    Date.parse(row.hour_utc) !== Date.parse(hourUtc) ||
    typeof row.spot_count !== "number" || !Number.isSafeInteger(row.spot_count) ||
    row.spot_count < 0) return null;
  return {
    band: row.band as string, continent: row.continent as string,
    hour_utc: hourUtc, spot_count: row.spot_count,
  };
}

type Storage = { baseUrl: string; anonKey: string };

interface CombinedSignal {
  signal: AbortSignal;
  /** Detaches the fallback path's listeners; a no-op on the native path. */
  dispose: () => void;
}

/**
 * Combines two AbortSignals into one that aborts when either does (#1642
 * round 3, item 2). Prefers the native AbortSignal.any, checked once at
 * runtime rather than assumed, and falls back to a manual listener
 * combination for a runtime that declares the type but doesn't implement it.
 * The fallback's `dispose()` removes its two `abort` listeners once the
 * caller is done with the combined signal (#1642 round 4, item 4): without
 * it, every one of up to 34 withOwnTimeout() calls per handler invocation
 * left a permanent listener on the shared, long-lived handler signal — the
 * listener itself is harmless (the handler signal only ever aborts once, if
 * at all) but never went away, building up for the life of the handler call.
 */
function combineSignals(a: AbortSignal, b: AbortSignal): CombinedSignal {
  if (typeof AbortSignal.any === "function") {
    return { signal: AbortSignal.any([a, b]), dispose: () => {} };
  }
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  const onAbort = () => controller.abort();
  a.addEventListener("abort", onAbort, { once: true });
  b.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onAbort);
      b.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Runs one request AND its body read inside a single fresh per-request
 * timeout budget, combined with the handler's overall deadline (#1642 round
 * 3, items 1 and 2). The per-request timer used to be cleared right after
 * fetch's headers arrived, leaving the body read (readBoundedJson) with no
 * timeout at all — a stalled body would hang until the platform killed the
 * handler, handing the caller Vercel's bare 504 instead of our JSON 502
 * (no CORS header, no Cache-Control). The timer now stays live until the
 * whole callback — fetch AND the body read — settles.
 *
 * Accepted trade-off (#1642 round 4, item 3): HANDLER_DEADLINE_MS is a
 * fixed wall-clock ceiling on the whole handler, not on each request, so a
 * request that starts after roughly 17s of a 20s-deadline call gets less
 * than its own full CLIENT_TIMEOUT_MS (the 3s anon statement_timeout plus a
 * 2s margin) before the handler deadline fires first. That's accepted to
 * keep the worst case under the 20s handler deadline above; either
 * abort — this request's own timer or the shared handler deadline — reaches
 * the caller as the same "Spot store timed out" 502.
 */
function withOwnTimeout<T>(
  handlerSignal: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);
  const { signal, dispose } = combineSignals(handlerSignal, controller.signal);
  return run(signal).finally(() => {
    clearTimeout(timer);
    dispose();
  });
}

async function readTable(
  storage: Storage,
  handlerSignal: AbortSignal,
  table: string,
  params: Record<string, string>,
): Promise<unknown[]> {
  const rows: unknown[] = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(`${storage.baseUrl}/rest/v1/${table}`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    url.searchParams.set("limit", String(PAGE_SIZE));
    url.searchParams.set("offset", String(offset));
    const { payload, contentRange } = await withOwnTimeout(handlerSignal, async (signal) => {
      const response = await fetch(url, {
        headers: { apikey: storage.anonKey, Authorization: `Bearer ${storage.anonKey}`, Prefer: "count=exact" },
        signal,
      });
      if (!response.ok) throw new Error("Spot store read failed");
      const payload = await readBoundedJson(response, RESPONSE_BYTE_LIMIT);
      return { payload, contentRange: response.headers.get("content-range") };
    });
    if (!Array.isArray(payload)) throw new Error("Invalid regional response");
    if (payload.length === 0) return rows;
    rows.push(...payload);
    offset += payload.length;
    const total = contentRange?.match(/\/(\d+)$/);
    if (total ? offset >= Number(total[1]) : payload.length < PAGE_SIZE) return rows;
  }
  throw new Error("Regional pagination limit exceeded");
}

async function guard(
  storage: Storage,
  handlerSignal: AbortSignal,
  rpc: string,
  args: Record<string, string>,
): Promise<boolean> {
  const valid = await withOwnTimeout(handlerSignal, async (signal) => {
    const response = await fetch(new URL(`${storage.baseUrl}/rest/v1/rpc/${rpc}`), {
      method: "POST",
      headers: { apikey: storage.anonKey, Authorization: `Bearer ${storage.anonKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(args),
      signal,
    });
    if (!response.ok) throw new Error("Regional validity check failed");
    return readBoundedJson(response, 1024);
  });
  if (typeof valid !== "boolean") throw new Error("Invalid regional validity response");
  return valid;
}

export async function handleSpotsHeatmapBaseline(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return spotOptionsResponse();
  if (req.method !== "GET") return spotJsonResponse({ error: "Method not allowed", baseline: [], current: [] }, 405, {
    Allow: "GET, OPTIONS", "Cache-Control": "no-store",
  });
  const limited = applyRateLimit(req, "spots/heatmap-baseline", 30, 60);
  if (limited) return limited;
  const storage = configuredStorage();
  if (!storage) return spotJsonResponse({ error: "Spot store not configured", baseline: [], current: [] }, 503, {
    "Cache-Control": "no-store",
  });

  const requestedAt = Date.now();
  const hourUtc = new Date(Math.floor(requestedAt / HOUR_MS) * HOUR_MS - HOUR_MS).toISOString();
  const handlerController = new AbortController();
  const handlerTimer = setTimeout(() => handlerController.abort(), HANDLER_DEADLINE_MS);
  try {
    const rawBaseline = await readTable(storage, handlerController.signal, "region_activity_climatology", {
      select: "band,continent,hour_of_day,p25,p50,p75,p95,sample_count,computed_at",
      hour_of_day: `eq.${new Date(hourUtc).getUTCHours()}`,
      order: "band.asc,continent.asc,hour_of_day.asc",
    });
    let baseline = rawBaseline.map(parseHeatmapBaselineRow).filter((row): row is HeatmapBaselineRow => row !== null);
    const rawCurrent = await readTable(storage, handlerController.signal, "region_hourly_stats", {
      select: "band,continent,hour_utc,spot_count",
      hour_utc: `eq.${hourUtc}`, order: "band.asc,continent.asc",
    });
    let current = rawCurrent.map((row) => parseRegionalHourRow(row, hourUtc)).filter((row): row is RegionalHourRow => row !== null);
    let computedAt = baseline.length ? baseline.reduce((a, b) => Date.parse(a.computed_at) < Date.parse(b.computed_at) ? a : b).computed_at : null;
    // Check the oldest snapshot once: every newer row must also pass. Known
    // gaps and mixed rebuild snapshots fail closed, without exposing the ledger.
    if (computedAt && !await guard(storage, handlerController.signal, "spot_aggregation_baseline_current", {
      p_aggregation: "region_hourly", p_computed_at: computedAt,
    })) {
      baseline = [];
      computedAt = null;
    }
    if (current.length && !await guard(storage, handlerController.signal, "spot_aggregation_hour_readable", {
      p_aggregation: "region_hourly", p_hour: hourUtc,
    })) current = [];

    // Never carry an hourly response across the next UTC boundary. A missing
    // current hour is retried soon so the collector's settling delay is visible.
    const cacheSeconds = Math.max(0, Math.min(3600, Math.floor(((Math.floor(requestedAt / HOUR_MS) + 1) * HOUR_MS - Date.now()) / 1000)));
    return spotJsonResponse({ baseline, current, meta: {
      schemaVersion: 2, fetchedAt: new Date().toISOString(), hour_utc: hourUtc, computedAt,
    } }, 200, { "Cache-Control": current.length && baseline.length
      ? `public, max-age=${cacheSeconds}, s-maxage=${cacheSeconds}` : "no-store" });
  } catch (error) {
    const message = isErrorNamed(error, "AbortError", "TimeoutError")
      ? "Spot store timed out" : "Spot store unavailable";
    return spotJsonResponse({ error: message, baseline: [], current: [] }, 502, { "Cache-Control": "no-store" });
  } finally {
    clearTimeout(handlerTimer);
  }
}
