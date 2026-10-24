/**
 * Vercel Edge Function: NWS Weather Alerts Proxy
 * Fetches active US weather alerts from api.weather.gov, which drops
 * direct browser connections intermittently and wants an identifying
 * User-Agent (a forbidden header in browser fetch). Proxying lets the
 * CDN absorb NWS flakiness and share one upstream fetch across clients.
 *
 * Cache: 5 minutes with 10-minute stale-while-revalidate
 */

import { applyRateLimit } from "../rateLimit";
import {
  providerRecord,
  providerHasError,
  providerGeometry,
  providerOptionalText,
  parseProviderJson,
  providerErrorStatus,
} from "../../../src/lib/api/providerEnvelope";
import { upstreamFailureResponse } from "./atmos";

/**
 * Get the allowed CORS origin based on environment.
 * Never returns wildcard "*" to prevent security issues.
 */
function getAllowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.vercel.app";
}

const NWS_ALERTS_URL =
  "https://api.weather.gov/alerts/active?status=actual&message_type=alert";

export async function handleWeatherAlerts(
  request: Request,
): Promise<Response> {
  const origin = getAllowedOrigin();
  const corsHeaders = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  const limited = applyRateLimit(request, "weather/alerts", 10, 60);
  if (limited) return limited;

  try {
    const response = await fetch(NWS_ALERTS_URL, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        Accept: "application/geo+json",
        "User-Agent": "(Propulse, contact@propulse.app)",
      },
    });

    if (!response.ok) {
      return upstreamFailureResponse("NWS alerts upstream failed", response.status, corsHeaders);
    }

    const data = await response.text();
    const payload: unknown = parseProviderJson(data, response.status);
    if (
      !providerRecord(payload) ||
      providerHasError(payload) ||
      payload.type !== "FeatureCollection" ||
      !Array.isArray(payload.features) ||
      !payload.features.every(
        (feature) =>
          providerRecord(feature) &&
          feature.type === "Feature" &&
          providerRecord(feature.properties) &&
          typeof feature.id === "string" &&
          typeof feature.properties.event === "string" &&
          typeof feature.properties.severity === "string" &&
          typeof feature.properties.areaDesc === "string" &&
          providerGeometry(feature.geometry) &&
          [
            feature.properties.headline,
            feature.properties.urgency,
            feature.properties.certainty,
            feature.properties.response,
            feature.properties.instruction,
          ].every(providerOptionalText),
      )
    ) {
      return upstreamFailureResponse(
        "NWS alerts response was invalid",
        response.status,
        corsHeaders,
      );
    }

    return new Response(data, {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/geo+json",
        "Cache-Control": "s-maxage=300, stale-while-revalidate=600",
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error(`NWS alerts fetch failed: ${message}`);
    return upstreamFailureResponse("NWS alerts upstream unavailable", providerErrorStatus(error), corsHeaders);
  }
}
