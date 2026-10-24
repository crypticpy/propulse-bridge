/**
 * Ingestion Health API - Vercel Edge Function
 *
 * Proxies the collector's structured per-adapter health (#1508 Stage 0:
 * observed/accepted rates, shed/filtered counts, coverage in force) so
 * ingestion health — invisible to the product until now (#1508 finding
 * F10) — is readable off the deployed app instead of only the collector's
 * Railway-internal /health.
 *
 * Modelled on handleLightningStrikes (./lightning.ts): same COLLECTOR_URL
 * default, same timeout/cache shape, same uncached 502
 * when the collector cannot be reached.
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

/**
 * Fields of collector `AdapterHealth` this anonymous endpoint may republish.
 * An ALLOWLIST, not a denylist: re-emitting the collector body unchanged made
 * every field the collector ever adds under `adapters` public, and two of them
 * (`lastErrorMessage`, `samplingEpoch.lastError`) carry raw upstream and
 * Postgres error text — PostgREST messages naming tables and constraints,
 * `permission denied for function …`, statement-timeout bodies, MQTT/telnet
 * host:port detail. The full text stays in the collector log; callers get only
 * whether an error is outstanding, via `hasLastError` plus the `lastErrorAt`
 * timestamp. `hasLastError` reflects the collector's `lastErrorActive` (an
 * error still outstanding), not merely whether `lastErrorMessage` has ever
 * been set — otherwise a single transient error at boot would read as
 * permanently unhealthy for the life of the process even after recovery.
 */
const ADAPTER_ALLOWED_FIELDS = [
  "enabled",
  "connected",
  "observedPerSecond",
  "acceptedPerSecond",
  "shed",
  "filtered",
  "lastSuccessAt",
  "lastErrorAt",
  "coverage",
] as const;

/** Provenance bookkeeping, minus its free-text `lastError`. */
const SAMPLING_EPOCH_ALLOWED_FIELDS = [
  "registered",
  "epochId",
  "attempts",
] as const;

/**
 * Why each upstream above a failover source's live one is down (#4546:
 * dxcluster's `feedsDown`), republished field by field: a short node name,
 * a reason from a fixed set, a timestamp and a count. Anything else in an
 * entry, or an entry that does not fit, is dropped.
 */
const FEED_DOWN_REASONS: ReadonlySet<unknown> = new Set([
  "accepting-none",
  "accepting-too-few",
  "silent",
  "closed",
  "unreachable",
]);
const FEED_NAME = /^[a-z0-9-]{1,32}$/;

function shapeFeed(value: unknown): string | undefined {
  return typeof value === "string" && FEED_NAME.test(value) ? value : undefined;
}

function shapeFeedsDown(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const shaped: Record<string, unknown>[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { feed, reason, at, spotLines } = entry as Record<string, unknown>;
    if (
      shapeFeed(feed) === undefined ||
      !FEED_DOWN_REASONS.has(reason) ||
      typeof at !== "string" ||
      Number.isNaN(Date.parse(at)) ||
      typeof spotLines !== "number" ||
      !Number.isSafeInteger(spotLines) ||
      spotLines < 0
    ) {
      continue;
    }
    shaped.push({ feed, reason, at, spotLines });
  }
  return shaped;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * How much of the reference feed dxcluster's live node passed on (#4546
 * r2: `feedCoverage`), republished field by field, or nothing when any
 * field does not fit.
 */
function shapeFeedCoverage(
  value: unknown,
): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { feed, delivered, expected, unknown, windowMinutes, at } =
    value as Record<
    string,
    unknown
  >;
  if (
    shapeFeed(feed) === undefined ||
    !count(delivered) ||
    !count(expected) ||
    delivered > expected ||
    !count(unknown) ||
    !count(windowMinutes) ||
    typeof at !== "string" ||
    Number.isNaN(Date.parse(at))
  ) {
    return undefined;
  }
  return { feed, delivered, expected, unknown, windowMinutes, at };
}

function pickAllowed(
  source: Record<string, unknown>,
  allowed: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const field of allowed) {
    if (field in source) picked[field] = source[field];
  }
  return picked;
}

/**
 * Narrow the collector's /health body down to its `adapters` map. The
 * collector's health server is Node-side, not shared TypeScript, so this
 * validates shape defensively rather than importing collector types.
 */
export function shapeIngestionAdapters(
  raw: unknown,
): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== "object") return {};
  const adapters = (raw as { adapters?: unknown }).adapters;
  if (!adapters || typeof adapters !== "object") return {};

  const shaped: Record<string, Record<string, unknown>> = {};
  for (const [source, health] of Object.entries(
    adapters as Record<string, unknown>,
  )) {
    if (!health || typeof health !== "object") continue;
    const entry = health as Record<string, unknown>;

    const adapter = pickAllowed(entry, ADAPTER_ALLOWED_FIELDS);
    const feed = shapeFeed(entry.feed);
    if (feed !== undefined) adapter.feed = feed;
    const feedsDown = shapeFeedsDown(entry.feedsDown);
    if (feedsDown.length > 0) adapter.feedsDown = feedsDown;
    const feedCoverage = shapeFeedCoverage(entry.feedCoverage);
    if (feedCoverage !== undefined) adapter.feedCoverage = feedCoverage;
    adapter.hasLastError = entry.lastErrorActive === true;

    const epoch = entry.samplingEpoch;
    if (epoch && typeof epoch === "object") {
      const epochEntry = epoch as Record<string, unknown>;
      const shapedEpoch = pickAllowed(epochEntry, SAMPLING_EPOCH_ALLOWED_FIELDS);
      shapedEpoch.hasLastError = typeof epochEntry.lastError === "string";
      adapter.samplingEpoch = shapedEpoch;
    }

    shaped[source] = adapter;
  }
  return shaped;
}

export async function handleIngestionHealth(req: Request) {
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

  const limited = applyRateLimit(req, "health/ingestion", 20, 60);
  if (limited) return limited;

  const collectorUrl =
    process.env.COLLECTOR_URL ||
    "https://collector-production-a966.up.railway.app";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);

  try {
    const response = await fetch(`${collectorUrl}/`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "Propulse/1.0 (Edge Function)",
      },
      signal: controller.signal,
    });

    // The collector's /health intentionally 503s while any source is
    // stale (see collector/src/health.ts), but the adapters payload
    // underneath is still meaningful in that state, so this reads the
    // body instead of gating on response.ok.
    const data: unknown = await readProviderJson(response);
    if (
      !providerRecord(data) ||
      providerHasError(data) ||
      !("adapters" in data) ||
      !data.adapters ||
      typeof data.adapters !== "object" ||
      Array.isArray(data.adapters) ||
      !Object.values(data.adapters).every(
        (adapter) =>
          providerRecord(adapter) && typeof adapter.connected === "boolean",
      ) ||
      (!response.ok &&
        !(
          response.status === 503 &&
          "status" in data &&
          data.status === "degraded"
        ))
    ) {
      return unavailable(
        `Collector health returned ${response.status}.`,
        response.status,
      );
    }

    const adapters = shapeIngestionAdapters(data);
    const status = (data as { status?: unknown }).status;

    return new Response(
      JSON.stringify({
        available: true,
        status: typeof status === "string" ? status : "unknown",
        adapters,
        observedAt: new Date().toISOString(),
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "s-maxage=10, stale-while-revalidate=5",
          ...CORS_HEADERS,
        },
      },
    );
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === "AbortError";
    return unavailable(
      isTimeout
        ? "Collector health request timed out."
        : "Collector is temporarily unavailable.",
      providerErrorStatus(error),
    );
  } finally {
    clearTimeout(timeout);
  }
}
