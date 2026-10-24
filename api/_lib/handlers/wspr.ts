/** Real recent WSPR observations from the public WSPR.live ClickHouse API. */

import { applyRateLimit } from "../rateLimit";
import {
  readJsonNumber,
  type JsonNumberRule,
  type UpstreamNumberProblem,
} from "../../../collector/src/lib/upstreamNumber.js";
import { parseUtcTimestamp } from "../../../collector/src/lib/utcTime.js";
import { readSnrJson } from "../../../src/lib/spots/reportedSnr.js";

function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

/** A wspr.live row whose every field was admitted, as the API serves it. */
export interface WsprSpot {
  txCallsign: string;
  txGrid: string;
  txLat: number;
  txLon: number;
  rxCallsign: string;
  rxGrid: string;
  rxLat: number;
  rxLon: number;
  band: number;
  frequency: number;
  snr: number;
  power: number;
  drift: number;
  distance: number;
  time: string;
}

export type WsprRefusalProblem =
  UpstreamNumberProblem | "invalid_time" | "invalid_json" | "not_an_object";

/** Why a row was refused, counted under "<field>:<problem>". */
export interface WsprRowRefusal {
  field: string;
  problem: WsprRefusalProblem;
}

// The proxy stores nothing, so every rule names the neutral column: storage
// never refuses, only the JSON value and its bounds do.
const STORE_NOTHING = "double precision" as const;

const LATITUDE: JsonNumberRule = {
  column: STORE_NOTHING,
  min: -90,
  max: 90,
};
const LONGITUDE: JsonNumberRule = {
  column: STORE_NOTHING,
  min: -180,
  max: 180,
};
// wspr.live band codes (Int16): -1 LF, 0 MF, then MHz numbers (1, 3, …,
// 1296). Undocumented microwave codes within Int16 still pass.
// https://wspr.live/#database-fields
const BAND: JsonNumberRule = {
  column: STORE_NOTHING,
  integer: true,
  min: -1,
  max: 32767,
};
// wspr.live stores frequency as UInt64 Hz: any positive integer the runtime
// holds exactly. No allocation ceiling: multi-GHz spots are legitimate.
const FREQUENCY_HZ: JsonNumberRule = {
  column: STORE_NOTHING,
  integer: true,
  positive: true,
};
// wspr.live stores snr as Int8; the shared reader's ±999 grammar is wider,
// so the column range is applied after it.
const SNR_MIN = -128;
const SNR_MAX = 127;
// WSPR power levels are 0..60 dBm (src/lib/wspr/wsprCodec.ts).
const POWER_DBM: JsonNumberRule = {
  column: STORE_NOTHING,
  integer: true,
  min: 0,
  max: 60,
};
// wsprd reports single-digit drift (recorded -2..1); ±50 Hz is far past any
// physical decode while catching corrupt values.
const DRIFT_HZ: JsonNumberRule = {
  column: STORE_NOTHING,
  integer: true,
  min: -50,
  max: 50,
};
// Great-circle km: half the circumference (π × 6371 ≈ 20015.1) plus 1 margin.
const DISTANCE_KM: JsonNumberRule = {
  column: STORE_NOTHING,
  integer: true,
  min: 0,
  max: 20016,
};

/**
 * Why readSnrJson refused value. Called only on refusal, so the fallthrough
 * is the range: an integer, non-negative-zero JSON number it refused can only
 * be past ±999.
 */
function snrProblem(value: unknown): UpstreamNumberProblem {
  if (value === undefined) return "missing_field";
  if (value === null) return "null_value";
  if (typeof value !== "number") return "unexpected_type";
  if (!Number.isFinite(value)) return "too_large";
  if (Object.is(value, -0)) return "negative_zero";
  if (!Number.isInteger(value)) return "not_an_integer";
  return "out_of_range";
}

/**
 * An upstream string: present, a string, and for a callsign non-blank. A
 * locator may be empty (position rides on lat/lon; the grid is a label).
 */
function readText(
  value: unknown,
  field: "callsign" | "locator",
): { value: string } | { problem: UpstreamNumberProblem } {
  if (value === undefined) return { problem: "missing_field" };
  if (value === null) return { problem: "null_value" };
  if (typeof value !== "string") return { problem: "unexpected_type" };
  if (field === "callsign" && value.trim() === "")
    return { problem: "blank_field" };
  return { value };
}

function readTime(
  value: unknown,
): { value: string } | { problem: UpstreamNumberProblem | "invalid_time" } {
  if (value === undefined) return { problem: "missing_field" };
  if (value === null) return { problem: "null_value" };
  if (typeof value !== "string") return { problem: "unexpected_type" };
  // wspr.live stamps UTC without a zone ("2026-10-05 03:20:00"); the shared
  // calendar check reads a zoneless stamp as UTC and refuses rolled-over
  // fields (2026-02-30) instead of moving them.
  if (parseUtcTimestamp(value) === null) return { problem: "invalid_time" };
  return { value };
}

function readField(
  row: Record<string, unknown>,
  field: string,
  rule: JsonNumberRule,
): number | UpstreamNumberProblem {
  const read = readJsonNumber(row[field], rule);
  return "problem" in read ? read.problem : read.value;
}

/**
 * One parsed JSONEachRow line as the API serves it, or the first field that
 * refuses it. Field order follows the SELECT, so one row counts one reason
 * and the handler's discarded count always equals its reason counts' sum.
 */
export function parseWsprRow(
  value: unknown,
): { spot: WsprSpot } | { refusal: WsprRowRefusal } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { refusal: { field: "line", problem: "not_an_object" } };
  }
  const row = value as Record<string, unknown>;
  const refuse = (
    field: string,
    problem: WsprRefusalProblem,
  ): { refusal: WsprRowRefusal } => ({ refusal: { field, problem } });

  const txSign = readText(row.tx_sign, "callsign");
  if ("problem" in txSign) return refuse("tx_sign", txSign.problem);
  const txLat = readField(row, "tx_lat", LATITUDE);
  if (typeof txLat !== "number") return refuse("tx_lat", txLat);
  const txLon = readField(row, "tx_lon", LONGITUDE);
  if (typeof txLon !== "number") return refuse("tx_lon", txLon);
  const txLoc = readText(row.tx_loc, "locator");
  if ("problem" in txLoc) return refuse("tx_loc", txLoc.problem);
  const rxSign = readText(row.rx_sign, "callsign");
  if ("problem" in rxSign) return refuse("rx_sign", rxSign.problem);
  const rxLat = readField(row, "rx_lat", LATITUDE);
  if (typeof rxLat !== "number") return refuse("rx_lat", rxLat);
  const rxLon = readField(row, "rx_lon", LONGITUDE);
  if (typeof rxLon !== "number") return refuse("rx_lon", rxLon);
  const rxLoc = readText(row.rx_loc, "locator");
  if ("problem" in rxLoc) return refuse("rx_loc", rxLoc.problem);
  const band = readField(row, "band", BAND);
  if (typeof band !== "number") return refuse("band", band);
  const frequency = readField(row, "frequency", FREQUENCY_HZ);
  if (typeof frequency !== "number") return refuse("frequency", frequency);
  if (!Number.isSafeInteger(frequency)) return refuse("frequency", "too_large");
  const snr = readSnrJson(row.snr);
  if (snr === null) return refuse("snr", snrProblem(row.snr));
  if (snr < SNR_MIN || snr > SNR_MAX) return refuse("snr", "out_of_range");
  const power = readField(row, "power", POWER_DBM);
  if (typeof power !== "number") return refuse("power", power);
  const drift = readField(row, "drift", DRIFT_HZ);
  if (typeof drift !== "number") return refuse("drift", drift);
  const distance = readField(row, "distance", DISTANCE_KM);
  if (typeof distance !== "number") return refuse("distance", distance);
  const time = readTime(row.time);
  if ("problem" in time) return refuse("time", time.problem);

  return {
    spot: {
      txCallsign: txSign.value,
      txGrid: txLoc.value,
      txLat,
      txLon,
      rxCallsign: rxSign.value,
      rxGrid: rxLoc.value,
      rxLat,
      rxLon,
      band,
      frequency,
      snr,
      power,
      drift,
      distance,
      time: time.value,
    },
  };
}

const WSPR_BAND_CODES: Record<string, number> = {
  "160m": 1,
  "80m": 3,
  "60m": 5,
  "40m": 7,
  "30m": 10,
  "20m": 14,
  "17m": 18,
  "15m": 21,
  "12m": 24,
  "10m": 28,
  "6m": 50,
};

function json(body: unknown, status: number, cacheControl: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
      "Access-Control-Allow-Origin": getAllowedOrigin(),
    },
  });
}

export async function handleWsprSpots(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": getAllowedOrigin(),
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const limited = applyRateLimit(req, "wspr/spots", 10, 60);
  if (limited) return limited;

  try {
    const requestUrl = new URL(req.url);
    const requestedBand = requestUrl.searchParams.get("band") ?? "all";
    const bandCode = WSPR_BAND_CODES[requestedBand];
    if (requestedBand !== "all" && bandCode == null) {
      return json(
        { error: "Unsupported WSPR band", source: "wspr.live", spots: [] },
        400,
        "no-store",
      );
    }

    const bandPredicate = bandCode == null ? "" : ` AND band = ${bandCode}`;
    const query =
      "SELECT tx_sign, tx_lat, tx_lon, tx_loc, " +
      "rx_sign, rx_lat, rx_lon, rx_loc, band, frequency, snr, power, " +
      "drift, distance, time FROM wspr.rx " +
      `WHERE time > subtractMinutes(now(), 30)${bandPredicate} ` +
      "ORDER BY time DESC LIMIT 300 FORMAT JSONEachRow";
    const apiUrl = `https://db1.wspr.live/?query=${encodeURIComponent(query)}`;
    const response = await fetch(apiUrl, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Propulse/1.0 (Ham Radio Toolset)",
      },
    });

    if (!response.ok) {
      return json(
        {
          error: "Live WSPR source unavailable",
          source: "wspr.live",
          live: false,
          spots: [],
        },
        502,
        "no-store",
      );
    }

    const text = await response.text();
    const spots: WsprSpot[] = [];
    let discarded = 0;
    const discardedReasons: Record<string, number> = {};
    const countRefused = (reason: string) => {
      discarded += 1;
      discardedReasons[reason] = (discardedReasons[reason] ?? 0) + 1;
    };
    for (const line of text.split("\n")) {
      if (line.trim().length === 0) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        countRefused("line:invalid_json");
        continue;
      }
      const parsed = parseWsprRow(row);
      if ("refusal" in parsed) {
        countRefused(`${parsed.refusal.field}:${parsed.refusal.problem}`);
        continue;
      }
      spots.push(parsed.spot);
    }
    const fetchedAt = new Date().toISOString();

    return json(
      {
        source: "wspr.live",
        live: true,
        band: requestedBand,
        count: spots.length,
        fetchedAt,
        spots,
        discarded,
        discardedReasons,
      },
      200,
      "s-maxage=120, stale-while-revalidate=60",
    );
  } catch (error) {
    console.error("WSPR proxy error:", error);
    return json(
      {
        error: "Live WSPR data unavailable",
        source: "wspr.live",
        live: false,
        spots: [],
      },
      500,
      "no-store",
    );
  }
}
