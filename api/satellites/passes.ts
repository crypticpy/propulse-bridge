import { applyRateLimit } from "../_lib/rateLimit";
import { ANON_STATEMENT_TIMEOUT_MS } from "../../src/lib/postgrestTimeoutBudget.js";
import {
  predictServerPasses,
  tleEpoch,
  TLE_VALIDITY_SECONDS,
  PASS_STEP_SECONDS,
  type PassInput,
  type StoredElements,
} from "../../src/lib/satellites/passes";

export const config = { runtime: "edge" };
const TTL_MS = 300000;
const COLLECTION_TTL_MS = 72 * 3600000;
type Result = { status: number; body: unknown; expires?: number };
const cache = new Map<string, { expires: number; body: unknown }>();
const pending = new Map<string, Promise<Result>>();
const cors = () => ({
  "Access-Control-Allow-Origin":
    process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
});

/** The TLE modulo-10 checksum: digits count their value, "-" counts 1. */
function tleChecksumValid(line: string): boolean {
  let sum = 0;
  for (const ch of line.slice(0, 68))
    sum += ch === "-" ? 1 : /\d/.test(ch) ? Number(ch) : 0;
  return sum % 10 === Number(line[68]);
}

function parse(request: Request, now: number): PassInput {
  const params = new URL(request.url).searchParams;
  const allowed = new Set([
    "norad",
    "lat",
    "lon",
    "start",
    "days",
    "uplinkHz",
    "downlinkHz",
  ]);
  for (const key of params.keys())
    if (!allowed.has(key) || params.getAll(key).length !== 1)
      throw new Error("Unknown or duplicate parameter");
  function number(name: string, min: number, max: number, fallback?: number) {
    const raw = params.get(name);
    if (raw === null && fallback !== undefined) return fallback;
    if (!raw?.trim() || !/^-?\d+(?:\.\d+)?$/.test(raw))
      throw new Error(`Invalid ${name}`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max)
      throw new Error(`Invalid ${name}`);
    return value;
  }
  const norad = number("norad", 1, 99999),
    days = number("days", 1, 7, 3);
  if (!Number.isInteger(norad) || !Number.isInteger(days))
    throw new Error("NORAD and days must be integers");
  const rawStart = params.get("start");
  const start =
    rawStart === null
      ? Math.floor(now / TTL_MS) * TTL_MS
      : Date.parse(rawStart);
  if (
    !Number.isFinite(start) ||
    (rawStart !== null && !/^\d{4}-\d{2}-\d{2}T.*Z$/.test(rawStart)) ||
    start < now - TTL_MS - 1000 ||
    start > now + 86400000
  )
    throw new Error("Invalid start window");
  return {
    norad,
    lat: number("lat", -90, 90),
    lon: number("lon", -180, 180),
    days,
    start,
    uplinkHz: number("uplinkHz", 0, 100e9, 0),
    downlinkHz: number("downlinkHz", 1, 100e9, 145800000),
  };
}

async function compute(input: PassInput, now: number): Promise<Result> {
  const host = process.env.SUPABASE_URL,
    key = process.env.SUPABASE_ANON_KEY;
  if (!host || !key)
    return { status: 503, body: { status: "not-configured", passes: [] } };
  const query = new URLSearchParams({
    norad_id: `eq.${input.norad}`,
    select: "norad_id,satellite_name,tle_line1,tle_line2,collected_at",
    order: "collected_at.desc",
    limit: "1",
  });
  try {
    const response = await fetch(
      `${host.replace(/\/$/, "")}/rest/v1/satellite_tle?${query}`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(ANON_STATEMENT_TIMEOUT_MS + 2000),
      },
    );
    if (!response.ok) throw new Error("Store unavailable");
    const rows: unknown = await response.json();
    if (!Array.isArray(rows)) throw new Error("Invalid store answer");
    if (rows.length === 0)
      return { status: 503, body: { status: "no-data", passes: [] } };
    const row: StoredElements = rows[0];
    if (
      !row ||
      row.norad_id !== input.norad ||
      typeof row.satellite_name !== "string" ||
      typeof row.collected_at !== "string" ||
      typeof row.tle_line1 !== "string" ||
      typeof row.tle_line2 !== "string" ||
      row.tle_line1.length !== 69 ||
      row.tle_line2.length !== 69 ||
      !row.tle_line1.startsWith("1 ") ||
      !row.tle_line2.startsWith("2 ") ||
      Number(row.tle_line1.slice(2, 7)) !== input.norad ||
      Number(row.tle_line2.slice(2, 7)) !== input.norad ||
      !tleChecksumValid(row.tle_line1) ||
      !tleChecksumValid(row.tle_line2)
    )
      throw new Error("Invalid elements");
    const collected = Date.parse(row.collected_at),
      epoch = tleEpoch(row.tle_line1);
    if (
      !Number.isFinite(collected) ||
      collected > now + 60000 ||
      epoch > now + 86400000
    )
      throw new Error("Invalid element timestamp");
    const orbitalExpiry = epoch + TLE_VALIDITY_SECONDS * 1000,
      collectionExpiry = collected + COLLECTION_TTL_MS;
    const tle = {
      observedAt: row.collected_at,
      epoch: new Date(epoch).toISOString(),
      staleAfterSeconds: COLLECTION_TTL_MS / 1000,
      orbitalValidUntil: new Date(orbitalExpiry).toISOString(),
    };
    if (collectionExpiry <= now || orbitalExpiry <= now)
      return { status: 422, body: { status: "stale-tle", tle, passes: [] } };
    if (input.start + input.days * 86400000 > orbitalExpiry)
      return {
        status: 422,
        body: { status: "tle-window-exceeded", tle, passes: [] },
      };
    const passes = predictServerPasses(row, input);
    const expires = Math.min(now + TTL_MS, collectionExpiry, orbitalExpiry);
    return {
      status: 200,
      expires,
      body: {
        status: "ok",
        norad: input.norad,
        name: row.satellite_name,
        observer: { lat: input.lat, lon: input.lon, altitudeKm: 0 },
        window: {
          start: new Date(input.start).toISOString(),
          end: new Date(input.start + input.days * 86400000).toISOString(),
        },
        generatedAt: new Date(now).toISOString(),
        expiresAt: new Date(expires).toISOString(),
        tle,
        resolution: {
          sweepSeconds: PASS_STEP_SECONDS,
          crossingToleranceSeconds: 0.25,
          dopplerMinimumSeconds: 60,
        },
        carriers: { uplinkHz: input.uplinkHz, downlinkHz: input.downlinkHz },
        passes,
      },
    };
  } catch {
    return { status: 502, body: { status: "unavailable", passes: [] } };
  }
}

export default async function handler(request: Request): Promise<Response> {
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors() });
  if (request.method !== "GET")
    return Response.json(
      { status: "method-not-allowed" },
      {
        status: 405,
        headers: {
          ...cors(),
          Allow: "GET, OPTIONS",
          "Cache-Control": "no-store",
        },
      },
    );
  const limited = applyRateLimit(request, "satellites/passes", 10, 60);
  if (limited) {
    limited.headers.set("Cache-Control", "no-store");
    return limited;
  }
  const now = Date.now();
  let input: PassInput;
  try {
    input = parse(request, now);
  } catch (error) {
    return Response.json(
      { status: "invalid-request", error: String(error) },
      { status: 400, headers: { ...cors(), "Cache-Control": "no-store" } },
    );
  }
  const cacheKey = JSON.stringify(input);
  for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key);
  let result = cache.get(cacheKey);
  if (!result) {
    let job = pending.get(cacheKey);
    if (!job) {
      if (pending.size >= 4)
        return Response.json(
          { status: "busy", passes: [] },
          {
            status: 503,
            headers: {
              ...cors(),
              "Cache-Control": "no-store",
              "Retry-After": "1",
            },
          },
        );
      job = compute(input, now);
      pending.set(cacheKey, job);
    }
    let computed;
    try {
      computed = await job;
    } finally {
      if (pending.get(cacheKey) === job) pending.delete(cacheKey);
    }
    if (computed.status !== 200 || computed.expires === undefined)
      return Response.json(computed.body, {
        status: computed.status,
        headers: { ...cors(), "Cache-Control": "no-store" },
      });
    result = { body: computed.body, expires: computed.expires };
    if (cache.size >= 64) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, result);
  }
  if (result.expires <= Date.now())
    return Response.json(
      { status: "stale-tle", passes: [] },
      { status: 422, headers: { ...cors(), "Cache-Control": "no-store" } },
    );
  // Private HTTP caching prevents a shared CDN bypassing per-IP rate limits.
  return Response.json(result.body, {
    headers: {
      ...cors(),
      "Cache-Control": `private, max-age=${Math.max(0, Math.floor((result.expires - Date.now()) / 1000))}, must-revalidate`,
    },
  });
}
