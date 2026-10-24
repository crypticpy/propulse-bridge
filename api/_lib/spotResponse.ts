import type { SpotStoreResult } from "./spotStore.js";

function allowedOrigin(): string {
  return process.env.ALLOWED_ORIGIN || "https://propulse.cloud";
}

export function spotJsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": allowedOrigin(),
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

export function spotOptionsResponse(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": allowedOrigin(),
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

/**
 * How long a CDN may keep an answer. A store answer is shared for at most
 * `maxAgeSeconds` and revalidated in the background for at most
 * `revalidateSeconds`, both cut to the time left before the store goes stale;
 * any other answer gets `degradedCacheControl`.
 */
export interface SpotCachePolicy {
  maxAgeSeconds: number;
  revalidateSeconds: number;
  degradedCacheControl: string;
}

/** The spot feeds' policy: they are polled every minute or faster. */
export const SPOT_CACHE_POLICY: SpotCachePolicy = {
  maxAgeSeconds: 30,
  revalidateSeconds: 300,
  degradedCacheControl: "s-maxage=15, stale-while-revalidate=60",
};

// Generic so a caller can pass a whole SpotStoreResult (rows and all) or just
// the freshness fields, as /api/activation/spots does (#4027).
export function spotCacheHeaders<T extends Omit<SpotStoreResult, "rows">>(
  result: T,
  policy: SpotCachePolicy = SPOT_CACHE_POLICY,
): Record<string, string> {
  const fetchedMs = Date.parse(result.fetchedAt);
  const observedMs = result.observedAt ? Date.parse(result.observedAt) : Number.NaN;
  const remainingSeconds =
    result.status === "ok" && Number.isFinite(fetchedMs) && Number.isFinite(observedMs)
      ? Math.max(
          0,
          Math.floor(
            (observedMs + result.staleAfterSeconds * 1_000 - fetchedMs) / 1_000,
          ),
        )
      : 0;
  const sharedMaxAge = Math.min(policy.maxAgeSeconds, remainingSeconds);
  const allowedStaleSeconds = Math.max(0, remainingSeconds - sharedMaxAge);
  return {
    "Cache-Control":
      result.status === "ok"
        ? `s-maxage=${sharedMaxAge}, stale-while-revalidate=${Math.min(
            policy.revalidateSeconds,
            allowedStaleSeconds,
          )}, stale-if-error=${allowedStaleSeconds}`
        : policy.degradedCacheControl,
    "X-Propulse-Spot-Status": result.status,
    ...(result.failureReason
      ? { "X-Propulse-Spot-Failure": result.failureReason }
      : {}),
    ...(result.upstreamStatus !== null
      ? { "X-Propulse-Spot-Upstream-Status": String(result.upstreamStatus) }
      : {}),
    ...(result.observedAt
      ? { "X-Propulse-Spot-Observed-At": result.observedAt }
      : {}),
  };
}
