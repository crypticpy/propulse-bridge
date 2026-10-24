/** Versioned contracts shared by the solar edge, cache, model, and widgets. */

export const SOLAR_SCHEMA_VERSION = 1 as const;

export type SolarSourceId =
  | "noaa-k-index"
  | "gfz-kp"
  | "noaa-solar-flux"
  | "noaa-magnetometer"
  | "noaa-magnetometer-24h"
  | "noaa-probabilities"
  | "noaa-sunspots"
  | "noaa-solar-cycle"
  | "noaa-xray"
  | "noaa-xray-24h"
  | "noaa-protons"
  | "noaa-dst"
  | "noaa-drap"
  | "noaa-flux-forecast"
  | "noaa-flux-outlook"
  | "nasa-cme"
  | "nasa-cme-arrivals"
  | "rice-geomag-forecasts"
  | "noaa-ovation-edge"
  | "swpc-scales"
  | "swpc-alerts"
  | "swpc-xray-latest"
  | "swpc-xray-flares-7d"
  | "swpc-flare-locations"
  | "swpc-solar-regions"
  | "swpc-aurora-power"
  | "swpc-solar-wind-mag"
  | "swpc-solar-wind-plasma"
  | "swpc-glotec"
  | "sdo-sun3d-frame"
  | "goes-suvi-sun3d-frame";

export type SolarWidgetState =
  | "loading"
  | "fresh"
  | "refreshing"
  | "stale"
  | "partial"
  | "empty"
  | "unavailable"
  | "error";

export type SolarCacheOutcome =
  | "network"
  | "fresh-cache"
  | "stale-cache"
  | "revalidated"
  | "stale-on-error"
  | "hard-expired"
  | "miss";

/**
 * Which of a product's ordered upstreams served an envelope. Only products
 * with more than one upstream carry it; `provider`, `sourceUrl` and
 * `observedAt` then describe that upstream, so a UI can name the serving
 * source and its data age.
 */
export interface SolarEnvelopeSource {
  /** Stable upstream id, e.g. "ccmc-donki" or "sidc-cactus". */
  id: string;
  /** True when an earlier upstream in the product's order was down. */
  fallback: boolean;
}

export interface SolarEnvelope<T> {
  schemaVersion: typeof SOLAR_SCHEMA_VERSION;
  sourceId: SolarSourceId;
  provider: string;
  product: string;
  data: T;
  observedAt: string;
  fetchedAt: string;
  sourceUrl: string;
  source?: SolarEnvelopeSource;
  warnings?: string[];
}

export interface SolarCachedEnvelope<T = unknown> {
  envelope: SolarEnvelope<T>;
  storedAt: number;
  softExpiresAt: number;
  hardExpiresAt: number;
  lastAttemptAt: number;
  lastAttemptError: SolarErrorBody | null;
  approximateBytes: number;
}

export interface SolarResource<T> {
  envelope: SolarEnvelope<T>;
  state: "fresh" | "stale";
  cacheOutcome: SolarCacheOutcome;
  observationAgeMs: number;
  lastError?: SolarErrorBody;
}

export type SolarErrorCode =
  | "METHOD_NOT_ALLOWED"
  /** The request's own query names nothing the route serves. */
  | "BAD_REQUEST"
  | "TIMEOUT"
  | "RATE_LIMITED"
  | "UPSTREAM_REJECTED"
  | "WRONG_CONTENT_TYPE"
  | "PAYLOAD_TOO_LARGE"
  | "SCHEMA_INVALID"
  | "EMPTY_REQUIRED_DATA"
  | "HARD_EXPIRED"
  | "CONTRACT_MISMATCH"
  | "NETWORK_ERROR"
  | "INTERNAL_ERROR";

export interface SolarErrorBody {
  error: {
    code: SolarErrorCode;
    message: string;
    sourceId?: SolarSourceId;
    retryable: boolean;
    upstreamStatus?: number;
  };
}

export function isSolarEnvelope(value: unknown): value is SolarEnvelope<unknown> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SolarEnvelope<unknown>>;
  return (
    candidate.schemaVersion === SOLAR_SCHEMA_VERSION &&
    typeof candidate.sourceId === "string" &&
    typeof candidate.provider === "string" &&
    typeof candidate.product === "string" &&
    typeof candidate.observedAt === "string" &&
    Number.isFinite(Date.parse(candidate.observedAt)) &&
    typeof candidate.fetchedAt === "string" &&
    Number.isFinite(Date.parse(candidate.fetchedAt)) &&
    typeof candidate.sourceUrl === "string" &&
    (candidate.source === undefined ||
      (typeof candidate.source === "object" &&
        candidate.source !== null &&
        typeof candidate.source.id === "string" &&
        typeof candidate.source.fallback === "boolean")) &&
    (candidate.warnings === undefined ||
      (Array.isArray(candidate.warnings) &&
        candidate.warnings.every((warning) => typeof warning === "string"))) &&
    "data" in candidate
  );
}

export function isSolarErrorBody(value: unknown): value is SolarErrorBody {
  if (!value || typeof value !== "object") return false;
  const error = (value as { error?: unknown }).error;
  return Boolean(
    error &&
      typeof error === "object" &&
      typeof (error as { code?: unknown }).code === "string" &&
      typeof (error as { message?: unknown }).message === "string",
  );
}
