/**
 * Vercel Edge Function: TEC (Total Electron Content) Proxy
 * Fetches global ionospheric TEC grid data from NOAA SWPC GloTEC to avoid CORS.
 *
 * The old `experimental/products/tec/tecmap-latest.json` endpoint was
 * retired (404). GloTEC instead publishes an index of per-timestamp GeoJSON
 * grid files (newest entry last); this proxy resolves the newest entry and
 * re-emits a lean `{ lat, lon, tec }` grid.
 *
 * Source: https://services.swpc.noaa.gov/products/glotec/geojson_2d_urt.json (index)
 *         -> newest entry's GeoJSON grid (~2.4 MB, 5184-point global grid,
 *            ~2.5°x5° spacing; properties include tec, anomaly, hmF2, NmF2)
 *
 * Served as the `swpc-glotec` solar source at /api/solar/tec, so its
 * deadline, byte budgets, rate limit and cache come from the source ledger
 * (src/lib/solar/sourcePolicies.ts). Every TEC reader uses this solar envelope.
 */

/**
 * Vercel Edge Function: Tropical Cyclone Proxy
 * Fetches NHC (National Hurricane Center) active storm data to avoid CORS.
 *
 * Source: https://www.nhc.noaa.gov/CurrentStorms.json
 * Cache: 15 minutes with 5 minute stale-while-revalidate
 */

/**
 * Vercel Edge Function: Winlink CMS Proxy
 * Fetches public RMS gateway listings from Winlink API to avoid CORS.
 *
 * Source: https://api.winlink.org
 * Cache: 1 hour with 10-minute stale-while-revalidate
 */

import {
  normalizeNhcStorm,
  type TropicalCyclone,
  type NhcDiagnostics,
  type NhcRefusal,
} from "../../../src/lib/api/tropical";
import { applyRateLimit } from "../rateLimit";
import { SaxesParser } from "saxes";
import {
  providerRecord,
  providerHasError,
  providerPosition,
  normalizeWinlinkGateways,
  readProviderJson,
  parseProviderJson,
  providerErrorStatus,
} from "../../../src/lib/api/providerEnvelope";
import { createSolarHandler, fetchSolarUpstream } from "../solarHandler";
import type { AdaptedProduct } from "../../../src/lib/solar/adapters";
import {
  parseUtcInstant,
  SolarValidationError,
} from "../../../src/lib/solar/normalization";
import { upstreamFailureResponse } from "./atmos";

/**
 * Get the allowed CORS origin based on environment.
 * Never returns wildcard "*" to prevent security issues.
 */
function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

// ─── GET /api/solar/tec ─────────────────────────────────────

const TEC_ORIGIN = "https://services.swpc.noaa.gov";

export interface TECGridPoint {
  lat: number;
  lon: number;
  tec: number;
}

interface CompactTECPayload {
  grid: TECGridPoint[];
  timestamp: string | null;
}

/**
 * Resolve the newest GloTEC grid URL from the SWPC index. The index is a
 * JSON array of `{ url, time_tag }` entries with the newest entry last.
 * `url` has been observed as a path relative to services.swpc.noaa.gov;
 * an absolute URL is handled too in case NOAA changes the format.
 */
export function resolveLatestTECGridUrl(index: unknown): string | null {
  if (!Array.isArray(index) || index.length === 0) return null;
  const latest = index[index.length - 1] as Record<string, unknown> | null;
  const url = latest?.url;
  if (typeof url !== "string" || url.length === 0) return null;
  // Only follow the index to SWPC's own GloTEC products: a relative path must
  // start with "/" (so ".evil.example" or "@evil.example" cannot change the
  // host), and the resolved URL must stay on TEC_ORIGIN under /products/glotec/.
  if (!url.startsWith("/") && !url.startsWith(`${TEC_ORIGIN}/`)) return null;
  let resolved: URL;
  try {
    resolved = new URL(url, TEC_ORIGIN);
  } catch {
    return null;
  }
  return resolved.origin === TEC_ORIGIN &&
    resolved.pathname.startsWith("/products/glotec/")
    ? resolved.href
    : null;
}

/**
 * Compact a GloTEC GeoJSON FeatureCollection into the lean grid contract the
 * client expects: `{ lat, lon, tec }` per point. Drops anomaly/hmF2/NmF2/
 * quality_flag, which the client does not use.
 */
export function compactTECPayload(data: unknown): CompactTECPayload {
  if (!data || typeof data !== "object") {
    return { grid: [], timestamp: null };
  }

  const { features, time_tag: timeTag } = data as Record<string, unknown>;
  if (!Array.isArray(features)) {
    return { grid: [], timestamp: null };
  }

  const grid: TECGridPoint[] = [];
  for (const feature of features) {
    if (!feature || typeof feature !== "object") continue;
    const { geometry, properties } = feature as Record<string, unknown>;
    const coordinates = (geometry as Record<string, unknown> | null)
      ?.coordinates;
    const tec = (properties as Record<string, unknown> | null)?.tec;
    if (
      !Array.isArray(coordinates) ||
      coordinates.length < 2 ||
      typeof tec !== "number" ||
      !Number.isFinite(tec)
    ) {
      continue;
    }
    const [lon, lat] = coordinates;
    if (typeof lon !== "number" || typeof lat !== "number") continue;
    grid.push({ lat, lon, tec });
  }

  return {
    grid,
    timestamp: typeof timeTag === "string" ? timeTag : null,
  };
}

interface GloTecData {
  /** The provider's `time_tag`, verbatim, as the TEC overlay has always read it. */
  timestamp: string;
  grid: TECGridPoint[];
}

/** A grid time this far ahead of the edge clock is a provider fault. */
const TEC_MAX_FUTURE_MS = 10 * 60_000;

/** Validate one GloTEC grid file and compact it for the `swpc-glotec` envelope. */
export function adaptGloTec(
  value: unknown,
  maxRows: number,
): AdaptedProduct<GloTecData> {
  if (
    !providerRecord(value) ||
    providerHasError(value) ||
    value.type !== "FeatureCollection" ||
    !Array.isArray(value.features)
  ) {
    throw new SolarValidationError("GloTEC provider envelope is invalid");
  }
  // Null TEC is a missing cell, not a malformed feature. All present
  // positions must still be valid even when their TEC cell is missing.
  if (
    !value.features.every(
      (feature) =>
        providerRecord(feature) &&
        feature.type === "Feature" &&
        providerRecord(feature.geometry) &&
        feature.geometry.type === "Point" &&
        providerPosition(feature.geometry.coordinates) &&
        providerRecord(feature.properties) &&
        (feature.properties.tec === null ||
          (typeof feature.properties.tec === "number" &&
            Number.isFinite(feature.properties.tec))),
    )
  ) {
    throw new SolarValidationError("GloTEC feature is invalid");
  }
  const { grid, timestamp } = compactTECPayload(value);
  if (grid.length === 0) {
    throw new SolarValidationError("GloTEC grid has no usable points", "empty");
  }
  if (grid.length > maxRows) {
    throw new SolarValidationError(
      `GloTEC grid has ${grid.length} points, more than its ${maxRows}-point layout`,
    );
  }
  const observedMs = parseUtcInstant(timestamp);
  if (timestamp === null || observedMs === null) {
    throw new SolarValidationError(
      "GloTEC grid has no valid time_tag",
      "timestamp",
    );
  }
  if (observedMs > Date.now() + TEC_MAX_FUTURE_MS) {
    throw new SolarValidationError(
      `GloTEC grid time_tag ${timestamp} is in the future`,
      "timestamp",
    );
  }
  return {
    data: { timestamp, grid },
    observedAt: new Date(observedMs).toISOString(),
  };
}

/** GET /api/solar/tec: the newest GloTEC grid the index lists. */
export const handleSolarTec = createSolarHandler({
  sourceId: "swpc-glotec",
  load: async (signal, policy) => {
    const options = {
      signal,
      accept: "json",
      maxBytes: policy.maxUpstreamBytes,
    } as const;
    const gridUrl = resolveLatestTECGridUrl(
      await fetchSolarUpstream(policy.sourceUrl, options),
    );
    if (!gridUrl) {
      throw new SolarValidationError(
        "SWPC GloTEC index listed no grid",
        "empty",
      );
    }
    return fetchSolarUpstream(gridUrl, options);
  },
  adapt: (raw, policy) => adaptGloTec(raw, policy.maxRows),
});

// ─── GET /api/atmos/tropical ────────────────────────────────────────────────
//
// Merges two independent upstreams into one payload:
//  - NHC CurrentStorms.json: Atlantic/E.Pacific active storms, normalized
//    into the app contract under `activeStorms` before caching. The client
//    trusts that proxy contract (src/lib/api/tropical.ts).
//  - JTWC's RSS feed: West Pacific / Indian Ocean / Southern Hemisphere
//    active systems, added under `jtwc`. JTWC failure is additive:
//    valid NHC storms remain available with `jtwcAvailable: false`.
//    NHC failure still refuses: the client has no NHC availability flag.

const NHC_URL = "https://www.nhc.noaa.gov/CurrentStorms.json";
const JTWC_RSS_URL = "https://www.metoc.navy.mil/jtwc/rss/jtwc.rss";

export type JtwcBasin = "wpac" | "io" | "shem";

export interface JtwcCyclone {
  id: string;
  name: string;
  basin: JtwcBasin;
  category: string;
  warningNumber: number | null;
  lat: number | null;
  lon: number | null;
  maxWinds: number | null;
  link: string | null;
}

/**
 * JTWC's RSS groups systems into a handful of fixed regional <item>s keyed
 * by <guid>. NWPAC-NIO-WARNINGS mixes West Pacific and North Indian Ocean
 * systems in one item; basin is then resolved per-system below. The
 * EPAC/CPAC item is NHC's territory and the advisories item covers
 * pre-cyclone disturbances rather than active cyclones, so both are
 * ignored here.
 */
const JTWC_ITEM_BASIN: Partial<Record<string, JtwcBasin | "mixed">> = {
  "NWPAC-NIO-WARNINGS": "mixed",
  "SH-WARNINGS": "shem",
};

const JTWC_SYSTEM_RE =
  /<b>\s*(Super Typhoon|Typhoon|Tropical Storm|Tropical Depression|Tropical Cyclone)\s+(\d{2}[A-Za-z])\s*\(([^)]+)\)\s*Warning\s*#?\s*(\d+)\s*<\/b>/gi;
const JTWC_COORD_RE =
  /(\d{1,2}(?:\.\d+)?)\s*([NS])\s+(\d{1,3}(?:\.\d+)?)\s*([EW])/;
const JTWC_WIND_RE =
  /(?:winds?|intensity)[^.\d]{0,20}(\d{2,3})\s*(?:kt|knots)/i;
const JTWC_LINK_RE = /<a href=['"]([^'"]+web\.txt)['"]/i;

function jtwcBasinForId(id: string, itemBasin: JtwcBasin | "mixed"): JtwcBasin {
  if (itemBasin !== "mixed") return itemBasin;
  return id.toUpperCase().endsWith("W") ? "wpac" : "io";
}

/**
 * Parses JTWC's RSS listing into individual active systems. Only the
 * regional items covering wpac/io/shem are considered; each is scanned for
 * per-system "<b>Typhoon 20W (Name) Warning #14</b>" headers, with
 * lat/lon/winds extracted from the surrounding text when present. Malformed
 * items or systems are skipped rather than failing the whole parse.
 */
export function parseJtwcRss(xml: string): JtwcCyclone[] {
  if (typeof xml !== "string" || xml.length === 0) return [];

  const cyclones: JtwcCyclone[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let itemMatch: RegExpExecArray | null;

  while ((itemMatch = itemRe.exec(xml)) !== null) {
    try {
      const itemBlock = itemMatch[1];
      const guid = itemBlock.match(/<guid>([^<]+)<\/guid>/)?.[1]?.trim();
      const itemBasin = guid ? JTWC_ITEM_BASIN[guid] : undefined;
      if (!itemBasin) continue;

      const description = itemBlock.match(
        /<description>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/,
      )?.[1];
      if (!description) continue;

      const headers = [...description.matchAll(JTWC_SYSTEM_RE)];
      for (let i = 0; i < headers.length; i++) {
        const header = headers[i];
        const [, category, id, name, warningNumRaw] = header;
        const start = header.index ?? 0;
        const end =
          i + 1 < headers.length
            ? (headers[i + 1].index ?? description.length)
            : description.length;
        const chunk = description.slice(start, end);

        let lat: number | null = null;
        let lon: number | null = null;
        const coordMatch = chunk.match(JTWC_COORD_RE);
        if (coordMatch) {
          const parsedLat =
            parseFloat(coordMatch[1]) *
            (coordMatch[2].toUpperCase() === "S" ? -1 : 1);
          const parsedLon =
            parseFloat(coordMatch[3]) *
            (coordMatch[4].toUpperCase() === "W" ? -1 : 1);
          if (
            Number.isFinite(parsedLat) &&
            Math.abs(parsedLat) <= 90 &&
            Number.isFinite(parsedLon) &&
            Math.abs(parsedLon) <= 180
          ) {
            lat = parsedLat;
            lon = parsedLon;
          }
        }

        let maxWinds: number | null = null;
        const windMatch = chunk.match(JTWC_WIND_RE);
        if (windMatch) {
          const parsed = parseInt(windMatch[1], 10);
          if (Number.isFinite(parsed)) maxWinds = parsed;
        }

        const warningNumber = warningNumRaw ? parseInt(warningNumRaw, 10) : NaN;

        cyclones.push({
          id: id.toUpperCase(),
          name: name.trim(),
          basin: jtwcBasinForId(id, itemBasin),
          category,
          warningNumber: Number.isFinite(warningNumber) ? warningNumber : null,
          lat,
          lon,
          maxWinds,
          link: chunk.match(JTWC_LINK_RE)?.[1] ?? null,
        });
      }
    } catch {
      // Skip malformed items rather than failing the whole feed.
      continue;
    }
  }

  return cyclones;
}

async function fetchJtwcCyclones(): Promise<{
  jtwc: JtwcCyclone[];
  jtwcAvailable: boolean;
  upstreamStatus: number | null;
}> {
  try {
    const response = await fetch(JTWC_RSS_URL, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: "application/rss+xml, text/xml",
        "User-Agent": "Propulse/1.0 (Ham Radio Solar Dashboard)",
      },
    });
    if (!response.ok)
      return {
        jtwc: [],
        jtwcAvailable: false,
        upstreamStatus: response.status,
      };
    const xml = await response.text();
    // XML must be well formed RSS with one channel, even when no systems
    // are active. HTML error pages and truncated XML never mean quiet seas.
    const parser = new SaxesParser({ xmlns: false });
    const path: string[] = [];
    let channels = 0;
    parser.on("doctype", () => {
      throw new Error("JTWC RSS doctype is invalid");
    });
    parser.on("opentag", (tag) => {
      if (path.length === 0 && tag.name !== "rss")
        throw new Error("JTWC root is not RSS");
      if (path.length === 1 && tag.name === "channel") channels++;
      if (tag.name.toLowerCase() === "error")
        throw new Error("JTWC reported an error");
      path.push(tag.name);
    });
    parser.on("closetag", () => {
      path.pop();
    });
    try {
      parser.write(xml).close();
    } catch {
      return {
        jtwc: [],
        jtwcAvailable: false,
        upstreamStatus: response.status,
      };
    }
    if (channels !== 1)
      return {
        jtwc: [],
        jtwcAvailable: false,
        upstreamStatus: response.status,
      };
    return {
      jtwc: parseJtwcRss(xml),
      jtwcAvailable: true,
      upstreamStatus: response.status,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`JTWC RSS fetch failed: ${message}`);
    return {
      jtwc: [],
      jtwcAvailable: false,
      upstreamStatus: providerErrorStatus(error),
    };
  }
}

/**
 * Fetches and normalizes the NHC payload to an object shape carrying
 * `activeStorms` (wrapping a bare top-level array, if that's what NHC
 * returns, so the merged response is always a single JSON object). Returns
 * the upstream status on failure so outages remain distinct from no storms.
 */
async function fetchNhcPayload(): Promise<{
  diagnostics?: NhcDiagnostics;
  payload: Record<string, unknown> | null;
  upstreamStatus: number | null;
}> {
  try {
    const response = await fetch(NHC_URL, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json",
        "User-Agent": "Propulse/1.0 (Ham Radio Solar Dashboard)",
      },
    });
    if (!response.ok) return { payload: null, upstreamStatus: response.status };

    const parsed: unknown = await readProviderJson(response);
    const storms: unknown = Array.isArray(parsed)
      ? parsed
      : providerRecord(parsed)
        ? parsed.activeStorms
        : null;
    if (providerHasError(parsed) || !Array.isArray(storms))
      return { payload: null, upstreamStatus: response.status };
    const normalized = storms.map(normalizeNhcStorm);
    const validStorms: TropicalCyclone[] = [];
    const refusals: NhcRefusal[] = [];
    const counted = new Map<
      string,
      { field: string; problem: string; count: number }
    >();
    for (const result of normalized) {
      if ("storm" in result) {
        validStorms.push(result.storm);
        continue;
      }
      refusals.push(result.refused);
      const { field, problem } = result.refused;
      const key = JSON.stringify([field, problem]);
      const reason = counted.get(key);
      if (reason) reason.count++;
      else counted.set(key, { field, problem, count: 1 });
    }
    const diagnostics: NhcDiagnostics | undefined = refusals.length
      ? {
          refusedCount: refusals.length,
          reasons: [...counted.values()],
          refusals,
        }
      : undefined;
    if (diagnostics)
      console.warn(
        JSON.stringify({ event: "nhc_storm_refusals", ...diagnostics }),
      );
    if (storms.length > 0 && validStorms.length === 0)
      return { payload: null, upstreamStatus: response.status, diagnostics };
    return {
      payload: {
        activeStorms: validStorms,
        ...(diagnostics
          ? { nhcPartial: true, nhcDiagnostics: diagnostics }
          : {}),
      },
      upstreamStatus: response.status,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`Tropical cyclone fetch failed: ${message}`);
    return { payload: null, upstreamStatus: providerErrorStatus(error) };
  }
}

export async function handleAtmosTropical(request: Request): Promise<Response> {
  const origin = getAllowedOrigin();
  const corsHeaders = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const limited = applyRateLimit(request, "atmos/tropical", 10, 60);
  if (limited) return limited;

  const [
    { payload: nhcPayload, upstreamStatus, diagnostics },
    { jtwc, jtwcAvailable },
  ] = await Promise.all([fetchNhcPayload(), fetchJtwcCyclones()]);

  if (!nhcPayload) {
    const failure = upstreamFailureResponse(
      "NHC upstream unavailable",
      upstreamStatus,
      corsHeaders,
    );
    if (!diagnostics) return failure;
    return new Response(
      JSON.stringify({
        ...(await failure.json()),
        nhcPartial: true,
        nhcDiagnostics: diagnostics,
      }),
      { status: failure.status, headers: failure.headers },
    );
  }

  return new Response(JSON.stringify({ ...nhcPayload, jtwc, jtwcAvailable }), {
    status: 200,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control":
        jtwcAvailable && nhcPayload.nhcPartial !== true
          ? "s-maxage=900, stale-while-revalidate=300"
          : "no-store",
    },
  });
}

// ─── GET /api/atmos/winlink ─────────────────────────────────────────────────

const WINLINK_URL =
  "https://api.winlink.org/channel/get?format=json&service=PUBLIC&mode=Packet,Winmor,ARDOP,VARA&key=public";

export async function handleAtmosWinlink(request: Request): Promise<Response> {
  const origin = getAllowedOrigin();
  const corsHeaders = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const limited = applyRateLimit(request, "atmos/winlink", 5, 60);
  if (limited) return limited;

  try {
    const response = await fetch(WINLINK_URL, {
      signal: AbortSignal.timeout(15_000),
      headers: {
        Accept: "application/json",
        "User-Agent": "Propulse/1.0 (Ham Radio Dashboard)",
      },
    });

    if (!response.ok) {
      return upstreamFailureResponse(
        "Winlink upstream failed",
        response.status,
        corsHeaders,
      );
    }

    const data = await response.text();
    const payload: unknown = parseProviderJson(data, response.status);
    try {
      normalizeWinlinkGateways(payload);
    } catch {
      return upstreamFailureResponse(
        "Winlink response was invalid",
        response.status,
        corsHeaders,
      );
    }

    return new Response(data, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "Cache-Control": "s-maxage=3600, stale-while-revalidate=600",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`Winlink fetch failed: ${message}`);
    return upstreamFailureResponse(
      "Winlink upstream unavailable",
      providerErrorStatus(error),
      corsHeaders,
    );
  }
}
