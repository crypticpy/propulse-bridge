import type { SolarWidgetState } from "./contracts";
import type { AdaptedProduct } from "./adapters";
import type { KpPoint } from "./dataTypes";
import {
  SolarValidationError,
  parseUtcInstant,
  toFiniteNumber,
} from "./normalization";

export const GFZ_JSON_ORIGIN = "https://kp.gfz.de/app/json/";
export const GFZ_LICENSE = "CC BY 4.0";
export const GFZ_ATTRIBUTION = "GFZ Potsdam";
export const GFZ_LICENSE_CREDIT = "GFZ Potsdam Kp, Ap, and Hp60 · CC BY 4.0";
export const GFZ_OUTAGE_BANNER =
  "GFZ Kp is unavailable. Showing the NOAA SWPC nowcast until GFZ recovers.";

/** Two 3-hour Kp buckets: the current interval plus one of publication slack. */
export const GFZ_KP_MAX_OBSERVATION_AGE_MS = 6 * 60 * 60 * 1000;

/** GFZ may headline only while the snapshot itself is still live. */
export function gfzIsLive(state: SolarWidgetState): boolean {
  return state === "fresh" || state === "partial" || state === "refreshing";
}

export type GfzIndexName = "Kp" | "Ap" | "Hp60";

export interface GfzIndexSample {
  value: number;
  time_tag: string;
  status: string | null;
}

export interface GfzGeomagneticProduct {
  kp: GfzIndexSample;
  ap: GfzIndexSample | null;
  hp60: GfzIndexSample | null;
  license: typeof GFZ_LICENSE;
  attribution: typeof GFZ_ATTRIBUTION;
}

export interface GfzIndexLoad {
  kp: unknown;
  ap: unknown;
  hp60: unknown;
  missing: string[];
}

export type DualKpSource = "gfz" | "swpc";

export interface DualKpReadout {
  primaryValue: number | null;
  primarySource: DualKpSource | null;
  gfzKp: number | null;
  gfzKpAt: string | null;
  gfzStatus: string | null;
  gfzAp: number | null;
  gfzHp60: number | null;
  swpcKp: number | null;
  swpcKpAt: string | null;
  swpcKind: KpPoint["kind"] | null;
  fallback: boolean;
  banner: string | null;
  credit: string | null;
}

/** GFZ rejects fractional seconds; whole-second UTC is required. */
export function gfzTimestamp(epochMs: number): string {
  return new Date(Math.floor(epochMs / 1000) * 1000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");
}

export function gfzJsonUrl(
  startIso: string,
  endIso: string,
  index: GfzIndexName,
): string {
  const url = new URL(GFZ_JSON_ORIGIN);
  url.searchParams.set("start", startIso);
  url.searchParams.set("end", endIso);
  url.searchParams.set("index", index);
  return url.toString();
}

export function buildGfzIndexRequests(nowMs: number): [string, string, string] {
  const end = gfzTimestamp(nowMs);
  const start = gfzTimestamp(nowMs - 3 * 24 * 60 * 60 * 1000);
  return [
    gfzJsonUrl(start, end, "Kp"),
    gfzJsonUrl(start, end, "Ap"),
    gfzJsonUrl(start, end, "Hp60"),
  ];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function latestFinite(
  values: unknown,
  timestamps: unknown,
  statuses: unknown,
  nowMs: number,
  min: number,
  max: number,
): GfzIndexSample | null {
  if (!Array.isArray(values) || !Array.isArray(timestamps)) return null;
  const statusList = Array.isArray(statuses) ? statuses : [];
  let best: GfzIndexSample | null = null;
  let bestTs = Number.NEGATIVE_INFINITY;
  const length = Math.min(values.length, timestamps.length);
  for (let i = 0; i < length; i++) {
    const value = toFiniteNumber(values[i]);
    const timestamp = parseUtcInstant(timestamps[i]);
    if (value === null || value < min || value > max) continue;
    if (timestamp === null || timestamp > nowMs) continue;
    if (timestamp >= bestTs) {
      const rawStatus = statusList[i];
      best = {
        value,
        time_tag: new Date(timestamp).toISOString(),
        status:
          typeof rawStatus === "string" && rawStatus.trim() ? rawStatus : null,
      };
      bestTs = timestamp;
    }
  }
  return best;
}

export function asGfzGeomagneticProduct(
  value: unknown,
): GfzGeomagneticProduct | undefined {
  const row = record(value);
  if (!row) return undefined;
  const kp = record(row.kp);
  if (!kp) return undefined;
  const kpValue = toFiniteNumber(kp.value);
  const kpAt = parseUtcInstant(kp.time_tag);
  if (kpValue === null || kpAt === null) return undefined;
  const ap = record(row.ap);
  const hp60 = record(row.hp60);
  const apValue = ap ? toFiniteNumber(ap.value) : null;
  const apAt = ap ? parseUtcInstant(ap.time_tag) : null;
  const hp60Value = hp60 ? toFiniteNumber(hp60.value) : null;
  const hp60At = hp60 ? parseUtcInstant(hp60.time_tag) : null;
  return {
    kp: {
      value: kpValue,
      time_tag: new Date(kpAt).toISOString(),
      status: typeof kp.status === "string" ? kp.status : null,
    },
    ap:
      ap && apValue !== null && apAt !== null
        ? {
            value: apValue,
            time_tag: new Date(apAt).toISOString(),
            status: typeof ap.status === "string" ? ap.status : null,
          }
        : null,
    hp60:
      hp60 && hp60Value !== null && hp60At !== null
        ? {
            value: hp60Value,
            time_tag: new Date(hp60At).toISOString(),
            status: typeof hp60.status === "string" ? hp60.status : null,
          }
        : null,
    license: GFZ_LICENSE,
    attribution: GFZ_ATTRIBUTION,
  };
}

export function adaptGfzIndices(
  value: unknown,
  nowMs = Date.now(),
): AdaptedProduct<GfzGeomagneticProduct> {
  const payload = record(value);
  if (!payload) {
    throw new SolarValidationError(
      "GFZ geomagnetic response must be an object",
    );
  }
  const kpBody = record(payload.kp);
  const apBody = record(payload.ap);
  const hp60Body = record(payload.hp60);
  const missing = Array.isArray(payload.missing)
    ? payload.missing.filter((item): item is string => typeof item === "string")
    : [];

  const kp = latestFinite(
    kpBody?.Kp,
    kpBody?.datetime,
    kpBody?.status,
    nowMs,
    0,
    9,
  );
  if (!kp) {
    throw new SolarValidationError(
      "GFZ Kp response contains no current observation",
      "empty",
    );
  }
  if (nowMs - Date.parse(kp.time_tag) > GFZ_KP_MAX_OBSERVATION_AGE_MS) {
    throw new SolarValidationError(
      "GFZ Kp response contains no current observation",
      "empty",
    );
  }

  const ap = latestFinite(
    apBody?.Ap,
    apBody?.datetime,
    apBody?.Apstatus ?? apBody?.status,
    nowMs,
    0,
    400,
  );
  // Hp60 can exceed 9 during severe storms; keep a wide but finite bound.
  const hp60 = latestFinite(
    hp60Body?.Hp60,
    hp60Body?.datetime,
    hp60Body?.status,
    nowMs,
    0,
    20,
  );

  const warnings = [
    ...missing.map((name) => `GFZ ${name} was unavailable in this fetch.`),
  ];
  const data: GfzGeomagneticProduct = {
    kp,
    ap,
    hp60,
    license: GFZ_LICENSE,
    attribution: GFZ_ATTRIBUTION,
  };
  return {
    data,
    observedAt: kp.time_tag,
    sourceUrl: GFZ_JSON_ORIGIN,
    ...(warnings.length ? { warnings } : {}),
  };
}

/** GFZ publishes `pre` / `def`. The card shows words, not those codes. */
export function gfzKpStatusWord(status: string | null): string | null {
  if (status === "pre") return "preliminary";
  if (status === "def") return "definitive";
  return null;
}

/**
 * Compact age for a key reading. WidgetShell's header clock uses this too,
 * so the card note and the header cannot drift apart.
 */
export function formatObservationAge(ageMs: number): string {
  if (ageMs < 60_000) return "just now";
  if (ageMs < 60 * 60_000) return `${Math.floor(ageMs / 60_000)}m ago`;
  if (ageMs < 24 * 60 * 60_000) return `${Math.floor(ageMs / 3_600_000)}h ago`;
  return `${Math.floor(ageMs / 86_400_000)}d ago`;
}

/** Short age for a comparison figure, matching the key-reading header clock. */
export function shortObservationAge(iso: string | null, nowMs: number): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return formatObservationAge(Math.max(0, nowMs - parsed));
}

/**
 * Numbers and words for the Kp card note. The licence stays in the page
 * footer and the detail modal, so this line can sit in the two-line slot
 * without the credit being the part that gets cut off.
 * When GFZ headlines, the header age is GFZ's; the SWPC figure carries its own.
 */
export function dualKpComparisonNote(readout: DualKpReadout, nowMs: number): string {
  const status = gfzKpStatusWord(readout.gfzStatus);
  const swpcAge =
    readout.primarySource === "gfz"
      ? shortObservationAge(readout.swpcKpAt, nowMs)
      : null;
  return [
    readout.gfzKp != null
      ? `GFZ ${readout.gfzKp.toFixed(1)}${status ? ` ${status}` : ""}`
      : null,
    readout.swpcKp != null
      ? `SWPC ${readout.swpcKp.toFixed(1)}${readout.swpcKind ? ` ${readout.swpcKind}` : ""}${swpcAge ? ` ${swpcAge}` : ""}`
      : null,
    readout.gfzAp != null ? `Ap ${Math.round(readout.gfzAp)}` : null,
    readout.gfzHp60 != null ? `Hp60 ${readout.gfzHp60.toFixed(1)}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

export function dualKpReadout(args: {
  gfz?: GfzGeomagneticProduct;
  gfzState: SolarWidgetState;
  swpc: KpPoint | null;
}): DualKpReadout {
  const gfz = args.gfz;
  const swpc = args.swpc;
  const gfzLive = Boolean(gfz) && gfzIsLive(args.gfzState);
  const gfzFailed =
    args.gfzState === "error" ||
    args.gfzState === "unavailable" ||
    args.gfzState === "stale" ||
    args.gfzState === "empty";
  const empty: DualKpReadout = {
    primaryValue: null,
    primarySource: null,
    gfzKp: null,
    gfzKpAt: null,
    gfzStatus: null,
    gfzAp: null,
    gfzHp60: null,
    swpcKp: swpc?.kp ?? null,
    swpcKpAt: swpc?.time_tag ?? null,
    swpcKind: swpc?.kind ?? null,
    fallback: gfzFailed,
    banner:
      gfzFailed && !swpc
        ? GFZ_OUTAGE_BANNER
        : gfzFailed
          ? GFZ_OUTAGE_BANNER
          : null,
    credit: null,
  };

  if (gfzLive && gfz) {
    return {
      primaryValue: gfz.kp.value,
      primarySource: "gfz",
      gfzKp: gfz.kp.value,
      gfzKpAt: gfz.kp.time_tag,
      gfzStatus: gfz.kp.status,
      gfzAp: gfz.ap?.value ?? null,
      gfzHp60: gfz.hp60?.value ?? null,
      swpcKp: swpc?.kp ?? null,
      swpcKpAt: swpc?.time_tag ?? null,
      swpcKind: swpc?.kind ?? null,
      fallback: false,
      banner: null,
      credit: GFZ_LICENSE_CREDIT,
    };
  }

  if (swpc) {
    return {
      ...empty,
      primaryValue: swpc.kp,
      primarySource: "swpc",
      fallback: gfzFailed,
      banner: gfzFailed ? GFZ_OUTAGE_BANNER : null,
    };
  }

  return empty;
}

export function authoritativeKp(
  gfz: GfzGeomagneticProduct | undefined,
  swpcKp: number | null | undefined,
  gfzState?: SolarWidgetState,
): number | null {
  if (gfz && (gfzState === undefined || gfzIsLive(gfzState))) {
    return gfz.kp.value;
  }
  return swpcKp ?? null;
}

export interface GeomagneticAlertSample {
  kp_index: number;
  /** Observation time of the Kp bucket, not the fetch clock. */
  time_tag: string;
  /**
   * Clock used for the 10-minute alert liveness gate. GFZ Kp buckets
   * start up to three hours ago, so this is `fetchedAt`; SWPC keeps
   * the existing bucket-start `time_tag`.
   */
  liveAt: string;
}

export function geomagneticAlertSample(args: {
  gfz?: GfzGeomagneticProduct;
  gfzState?: SolarWidgetState;
  fetchedAt?: string;
  swpc: { kp_index: number; time_tag: string } | null | undefined;
}): GeomagneticAlertSample | null {
  const gfzLive =
    args.gfz && (args.gfzState === undefined || gfzIsLive(args.gfzState));
  if (gfzLive && args.gfz && args.fetchedAt) {
    return {
      kp_index: args.gfz.kp.value,
      time_tag: args.gfz.kp.time_tag,
      liveAt: args.fetchedAt,
    };
  }
  if (!args.swpc) return null;
  return {
    kp_index: args.swpc.kp_index,
    time_tag: args.swpc.time_tag,
    liveAt: args.swpc.time_tag,
  };
}
