/**
 * Vercel Edge Function: POTA API Proxy
 *
 * Proxies requests to the Parks on the Air (POTA) API to avoid CORS restrictions.
 * Supports park search, park details, and park activation history.
 *
 * Cache: 5 minutes with 2 minute stale-while-revalidate for real answers.
 * An upstream failure (an error status, an unreachable host, a body that is
 * not what POTA sends) is a 502 with `no-store`, never a cached 200: the
 * search UI tells "no parks match" from "search unavailable" by status.
 *
 * SOTA summit lookup no longer goes through here (#2748): the SOTA API's terms
 * require prior approval for AI-written clients, so the activation search
 * reads the summit list the collector publishes to Supabase Storage instead
 * (collector/src/collectors/sotaSummits.ts, src/lib/activation/sotaSummits.ts).
 */

import { applyRateLimit } from "../rateLimit";
// QRT reads the same as /api/activation/spots. Imported from the collector
// module, not ./activationSpots, so this Edge route never loads the Node-only
// spot store reader (#4149).
import { isTerminalStatus } from "../../../collector/src/lib/activationSpots";

/** Get the allowed CORS origin based on environment */
function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

// ─── POTA ────────────────────────────────────────────────────────────────────

const POTA_API_BASE = "https://api.pota.app";

/** Standard headers for POTA API requests */
const POTA_HEADERS = {
  Accept: "application/json",
  "User-Agent": "Propulse/1.0 (Ham Radio Propagation Dashboard)",
};

/** Standard CORS response headers */
function potaCorsHeaders(): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": getAllowedOrigin(),
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  };
}

/** A failed upstream call: 502 with the reason, never cached. */
function upstreamFailure(error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status: 502,
    headers: { ...potaCorsHeaders(), "Cache-Control": "no-store" },
  });
}

/** Park record returned by POTA search */
interface POTAPark {
  reference: string;
  name: string;
  latitude: number;
  longitude: number;
  grid4: string;
  grid6: string;
  parktypeId: number;
  active: number;
  parkComments: string;
  accessibility: string;
  sensitivity: string;
  accessMethods: string;
  activationMethods: string;
  agencies: string;
  agencyURLs: string;
  parkURLs: string;
  website: string;
  createdByAdmin: string;
  entityId: number;
  locationDesc: string;
  locationName: string;
  entityName: string;
  firstActivator: string;
  firstActivationDate: string;
}

/** Normalized park for frontend consumption */
interface NormalizedPark {
  ref: string;
  name: string;
  location: string;
  grid: string;
  /** Omitted for `/lookup` results, which carry no status field. */
  active?: boolean;
}

/** Normalize a POTA park record for the frontend */
function normalizePark(park: POTAPark): NormalizedPark {
  return {
    ref: park.reference,
    name: park.name,
    location: park.locationDesc || park.locationName || "",
    grid: park.grid6 || park.grid4 || "",
    active: park.active === 1,
  };
}

/** A single result row from the POTA `/lookup` endpoint */
interface POTALookupEntry {
  type: string;
  id: number;
  display: string;
  value: string;
}

/** Normalize a POTA `/lookup` park entry for the frontend */
function normalizeLookupPark(entry: POTALookupEntry): NormalizedPark {
  const ref = entry.value;
  const display = entry.display ?? "";
  const name = display.startsWith(ref) ? display.slice(ref.length).trim() : display;
  return {
    ref,
    name,
    location: "",
    grid: "",
  };
}

/** A single row from the POTA `/spot/activator` feed */
interface POTASpotRow {
  activator?: unknown;
  invalid?: unknown;
  comments?: unknown;
  [key: string]: unknown;
}

/**
 * Base callsign for matching: trimmed, uppercased, with prefix/suffix
 * modifiers stripped. The longest slash-separated segment is the callsign
 * itself (W1ABC/P -> W1ABC, TI7/W1ABC -> W1ABC).
 */
function baseCallsign(callsign: string): string {
  return callsign
    .trim()
    .toUpperCase()
    .split("/")
    .reduce((best, part) => (part.length > best.length ? part : best), "");
}

export async function handleActivationPota(request: Request): Promise<Response> {
  // Handle CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...potaCorsHeaders(),
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const limited = applyRateLimit(request, "activation/pota", 60, 60);
  if (limited) return limited;

  const url = new URL(request.url);
  const search = url.searchParams.get("search");
  const ref = url.searchParams.get("ref");
  const activations = url.searchParams.get("activations");
  const activator = url.searchParams.get("activator");

  try {
    // Search parks
    if (search) {
      const potaUrl = `${POTA_API_BASE}/lookup?search=${encodeURIComponent(search)}`;
      const response = await fetch(potaUrl, { headers: POTA_HEADERS });

      if (!response.ok) {
        return upstreamFailure(`POTA API returned ${response.status}`);
      }

      // A lookup with no match is `[]`; anything else is a broken feed.
      const data = (await response.json()) as POTALookupEntry[] | null;
      if (!Array.isArray(data)) {
        return upstreamFailure("POTA lookup returned an unexpected body");
      }
      const parks = data
        .filter((entry) => entry && entry.type === "park")
        .slice(0, 10)
        .map(normalizeLookupPark);

      return new Response(JSON.stringify({ parks }), {
        status: 200,
        headers: {
          ...potaCorsHeaders(),
          "Cache-Control": "s-maxage=300, stale-while-revalidate=120",
        },
      });
    }

    // Get park details
    if (ref) {
      const potaUrl = `${POTA_API_BASE}/park/${encodeURIComponent(ref)}`;
      const response = await fetch(potaUrl, { headers: POTA_HEADERS });

      if (!response.ok) {
        return upstreamFailure(`POTA API returned ${response.status}`);
      }

      // POTA answers an unknown reference with HTTP 200 and a `null` body.
      const data = (await response.json()) as POTAPark | null;
      if (data === null) {
        return new Response(JSON.stringify({ error: `No POTA park ${ref}` }), {
          status: 404,
          headers: { ...potaCorsHeaders(), "Cache-Control": "no-store" },
        });
      }
      if (typeof data !== "object" || typeof data.reference !== "string") {
        return upstreamFailure("POTA park lookup returned an unexpected body");
      }
      const park = normalizePark(data);

      return new Response(JSON.stringify({ park }), {
        status: 200,
        headers: {
          ...potaCorsHeaders(),
          "Cache-Control": "s-maxage=300, stale-while-revalidate=120",
        },
      });
    }

    // Get park activations
    if (activations) {
      const potaUrl = `${POTA_API_BASE}/park/activations/${encodeURIComponent(activations)}`;
      const response = await fetch(potaUrl, { headers: POTA_HEADERS });

      if (!response.ok) {
        return upstreamFailure(`POTA API returned ${response.status}`);
      }

      const data = await response.json();

      return new Response(JSON.stringify(data), {
        status: 200,
        headers: {
          ...potaCorsHeaders(),
          "Cache-Control": "s-maxage=300, stale-while-revalidate=120",
        },
      });
    }

    // Check if a callsign is currently activating a POTA park
    if (activator) {
      const potaUrl = `${POTA_API_BASE}/spot/activator`;
      const response = await fetch(potaUrl, { headers: POTA_HEADERS });

      if (!response.ok) {
        return upstreamFailure(`POTA API returned ${response.status}`);
      }

      // No spots on the air is `[]`; anything else is a broken feed.
      const data = (await response.json()) as POTASpotRow[] | null;
      if (!Array.isArray(data)) {
        return upstreamFailure("POTA spot feed returned an unexpected body");
      }
      const target = baseCallsign(activator);
      const spots = data.filter((row) => {
        if (row?.invalid === true || row?.invalid === 1) return false;
        if (typeof row?.comments === "string" && isTerminalStatus(row.comments)) {
          return false;
        }
        return (
          typeof row?.activator === "string" &&
          baseCallsign(row.activator) === target
        );
      });

      return new Response(JSON.stringify({ spots }), {
        status: 200,
        headers: {
          ...potaCorsHeaders(),
          "Cache-Control": "s-maxage=60, stale-while-revalidate=30",
        },
      });
    }

    return new Response(
      JSON.stringify({
        error:
          "Missing query parameter. Use ?search=, ?ref=, ?activations=, or ?activator=",
      }),
      { status: 400, headers: potaCorsHeaders() },
    );
  } catch (error) {
    // Unreachable host, reset connection or a body that is not JSON.
    const message = error instanceof Error ? error.message : "Unknown error";
    return upstreamFailure(`Failed to fetch POTA data: ${message}`);
  }
}
