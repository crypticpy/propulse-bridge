/**
 * Vercel Edge Function: Satellite TLE reader
 * Serves the TLE (Two-Line Element) rows the collector stores in Supabase.
 *
 * Query params:
 *   ?group=<name>  — CelesTrak group name (default: "amateur")
 *
 * The collector is the only CelesTrak client (#4045). CelesTrak firewalls an
 * IP that over-fetches or keeps erroring, so this handler never fetches it
 * (or AMSAT) itself, not even on a cold cache: it answers from the
 * `satellite_tle` table or says why it cannot.
 *
 * Responses:
 *   200 `{ tle, observedAt, staleAfterSeconds, ... }`  rows collected within
 *       the last 72 h; `observedAt` is the oldest row's `collected_at`, and
 *       the elements stop being usable orbital input at observedAt +
 *       staleAfterSeconds.
 *   200 `{ stale: true, observedAt, staleAfterSeconds, ... }`  only older
 *       rows exist; their age is reported but the elements are withheld.
 *   503 `{ status: "no-data" }`  the collector has stored nothing for the
 *       group.
 *   503 `{ status: "not-configured" }`  no Supabase store is configured
 *       (local or self-hosted runs without one).
 *   502 `{ status: "unavailable" }`  the store did not answer.
 *
 * Cache:
 *   amateur: 2h with 30min stale-while-revalidate
 *   others:  4h with 1h stale-while-revalidate (change less frequently)
 */

import { applyRateLimit } from "../_lib/rateLimit";
import { ANON_STATEMENT_TIMEOUT_MS } from "../../src/lib/postgrestTimeoutBudget.js";

export const config = {
  runtime: "edge",
};

// Above the anon role's real statement_timeout (#1642 round 3, item 6): this
// was a bare AbortSignal.timeout(5000) with no relation to the anon role's
// actual 3s statement_timeout, so a genuine 57014 could race a client-side
// abort that had nothing to do with it. AbortSignal.timeout keeps the same
// signal armed for the whole fetch, including the body read below (unlike a
// manually-cleared AbortController), so no separate body-read fix is needed
// here.
const SUPABASE_TIMEOUT_MS = ANON_STATEMENT_TIMEOUT_MS + 2_000;

const ALLOWED_GROUPS = new Set([
  "amateur",
  "stations",
  "weather",
  "cubesat",
  "education",
  "engineering",
  "science",
]);

/** Cached elements older than this are stale, not usable orbital input. A
 *  data-age window in hours, not a request timeout. */
const FRESHNESS_HOURS = 72;
const MS_PER_HOUR = 3_600_000;
const STALE_AFTER_SECONDS = FRESHNESS_HOURS * 3_600;

function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": getAllowedOrigin(),
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
}

type StoreRead =
  | { kind: "rows"; tleText: string; collectedAt: string }
  | { kind: "empty" }
  | { kind: "not-configured" }
  | { kind: "unavailable" };

async function trySupabase(
  group: string,
  staleOnly = false,
): Promise<StoreRead> {
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) return { kind: "not-configured" };

  try {
    // Use PostgREST directly (no SDK needed in edge function)
    const cutoff = new Date(
      Date.now() - FRESHNESS_HOURS * MS_PER_HOUR,
    ).toISOString();
    const query = new URLSearchParams({
      tle_group: `eq.${group}`,
      select: "satellite_name,tle_line1,tle_line2,collected_at",
      collected_at: `${staleOnly ? "lte" : "gt"}.${cutoff}`,
      order: staleOnly ? "collected_at.asc" : "satellite_name",
      ...(staleOnly ? { limit: "1" } : {}),
    });
    const url = `${supabaseUrl}/rest/v1/satellite_tle?${query}`;
    const res = await fetch(url, {
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${supabaseAnonKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS),
    });

    if (!res.ok) return { kind: "unavailable" };

    const data: Array<{
      satellite_name: string;
      tle_line1: string;
      tle_line2: string;
      collected_at: string;
    }> = await res.json();

    if (!Array.isArray(data)) return { kind: "unavailable" };
    if (data.length === 0) return { kind: "empty" };

    // Reconstruct three-line TLE text from DB rows
    const tleText = data
      .map((row) => `${row.satellite_name}\n${row.tle_line1}\n${row.tle_line2}`)
      .join("\n");

    // Orphan rows can span many batches. The oldest returned row sets the age.
    const collectedAt = data.reduce(
      (oldest, row) =>
        Date.parse(row.collected_at) < Date.parse(oldest)
          ? row.collected_at
          : oldest,
      data[0].collected_at,
    );

    return { kind: "rows", tleText, collectedAt };
  } catch {
    return { kind: "unavailable" };
  }
}

function freshness(collectedAt: string, stale = false) {
  const age_hours = Math.max(
    0,
    (Date.now() - Date.parse(collectedAt)) / MS_PER_HOUR,
  );
  return {
    observedAt: collectedAt,
    staleAfterSeconds: STALE_AFTER_SECONDS,
    // Preserve collectedAt for overlay consumers; also expose the DB field name.
    _meta: {
      collectedAt,
      collected_at: collectedAt,
      age_hours,
      source: "collector" as const,
    },
    data_freshness: {
      collected_at: collectedAt,
      age_hours,
      status: stale ? "stale" : "fresh",
    },
  };
}

export default async function handler(request: Request): Promise<Response> {
  // Handle CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(),
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const limited = applyRateLimit(request, "satellites/tle", 10, 60);
  if (limited) return limited;

  // Parse group from query string, default to "amateur"
  const url = new URL(request.url);
  const group = url.searchParams.get("group") || "amateur";

  // Validate against whitelist
  if (!ALLOWED_GROUPS.has(group)) {
    return new Response(JSON.stringify({ error: "Invalid group" }), {
      status: 400,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-cache",
        ...corsHeaders(),
      },
    });
  }

  const cached = await trySupabase(group);
  if (cached.kind === "rows") {
    const cacheControl =
      group === "amateur"
        ? "s-maxage=7200, stale-while-revalidate=1800"
        : "s-maxage=14400, stale-while-revalidate=3600";

    return new Response(
      JSON.stringify({
        tle: cached.tleText,
        ...freshness(cached.collectedAt),
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": cacheControl,
          ...corsHeaders(),
        },
      },
    );
  }

  // No usable rows. Distinguish an expired cache from no stored data,
  // without exposing old elements as usable orbital input.
  const stale =
    cached.kind === "empty" ? await trySupabase(group, true) : cached;
  if (stale.kind === "rows") {
    return Response.json(
      {
        stale: true,
        ...freshness(stale.collectedAt, true),
      },
      { headers: { "Cache-Control": "no-cache", ...corsHeaders() } },
    );
  }

  const failure =
    stale.kind === "empty"
      ? {
          status: 503,
          body: {
            status: "no-data",
            group,
            error: `NO DATA: the collector has stored no TLEs for group "${group}"`,
          },
        }
      : stale.kind === "not-configured"
        ? {
            status: 503,
            body: {
              status: "not-configured",
              group,
              error: "TLE store not configured",
            },
          }
        : {
            status: 502,
            body: {
              status: "unavailable",
              group,
              error: "TLE store unavailable",
            },
          };
  return new Response(JSON.stringify(failure.body), {
    status: failure.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(),
    },
  });
}
