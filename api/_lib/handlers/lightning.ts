/**
 * Lightning Strike API - Vercel Edge Function
 *
 * Fetches buffered lightning strikes from the Propulse collector service,
 * which maintains a persistent WebSocket connection to Blitzortung.
 *
 * COLLECTOR_URL overrides the default Railway collector deployment.
 * An unreachable collector returns an uncached 502, never an empty success.
 *
 * Cache: 10 seconds with 5 second stale-while-revalidate
 */

import { applyRateLimit } from "../rateLimit";
import {
  providerRecord,
  providerHasError,
  readProviderJson,
  providerErrorStatus,
} from "../../../src/lib/api/providerEnvelope";
import { upstreamFailureResponse } from "./atmos";

/**
 * Get the allowed CORS origin based on environment
 * Never returns wildcard "*" to prevent security issues
 */
function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": getAllowedOrigin(),
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function unavailable(reason: string, upstreamStatus: number | null = null) {
  return upstreamFailureResponse(reason, upstreamStatus, CORS_HEADERS);
}

export async function handleLightningStrikes(req: Request) {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...CORS_HEADERS,
        "Access-Control-Max-Age": "86400",
      },
    });
  }

  const limited = applyRateLimit(req, "lightning/strikes", 20, 60);
  if (limited) return limited;

  const collectorUrl =
    process.env.COLLECTOR_URL ||
    "https://collector-production-a966.up.railway.app";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);

  try {
    const response = await fetch(`${collectorUrl}/lightning`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Propulse/1.0 (Edge Function)",
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      return unavailable(
        `Lightning collector returned ${response.status}.`,
        response.status,
      );
    }

    const data = await readProviderJson(response);

    // Validate response shape
    if (
      !providerRecord(data) ||
      providerHasError(data) ||
      !Array.isArray(data.strikes) ||
      !providerRecord(data.meta) ||
      data.meta.connected !== true ||
      !data.strikes.every(
        (strike) =>
          providerRecord(strike) &&
          [strike.lat, strike.lon, strike.time].every(
            (value) => typeof value === "number" && Number.isFinite(value),
          ) &&
          (strike.current_kA === null ||
            (typeof strike.current_kA === "number" &&
              Number.isFinite(strike.current_kA))) &&
          Math.abs(Number(strike.lat)) <= 90 &&
          Math.abs(Number(strike.lon)) <= 180,
      )
    ) {
      return unavailable(
        "Lightning collector response was invalid.",
        response.status,
      );
    }

    // Cap strikes to prevent canvas performance issues
    const strikes = data.strikes.slice(0, 5000);

    return new Response(JSON.stringify({ strikes, available: true }), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "s-maxage=10, stale-while-revalidate=5",
        ...CORS_HEADERS,
      },
    });
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "AbortError";
    return unavailable(
      isTimeout
        ? "Lightning collector request timed out."
        : "Lightning collector is temporarily unavailable.",
      providerErrorStatus(error),
    );
  } finally {
    clearTimeout(timeout);
  }
}
