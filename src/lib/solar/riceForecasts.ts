/**
 * #4044: rice_geomag_forecasts_latest's rows (the newest issue of every Rice
 * index, cadence and model the collector stored) as
 * `/api/solar/rice-forecasts` serves them: one array per index, each ordered
 * by cadence, then model (Boyle, Ram, Newell), then valid time.
 *
 * The envelope's `observedAt` is the newest issue across every index and is
 * never renewed: Rice stalled for 32 hours in October 2026, and a stale issue
 * is served with its own time and a warning naming how old each index is.
 *
 * Imported by api/, so every relative import carries `.js`.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { RiceForecastPoint, RiceForecasts } from "./dataTypes.js";
import { SolarValidationError, parseUtcInstant } from "./normalization.js";
import type { SolarSourcePolicy } from "./sourcePolicies.js";

type RiceIndex = "kp" | "dst" | "ae" | "boyle";

const INDICES: readonly RiceIndex[] = ["kp", "dst", "ae", "boyle"];
const CADENCES: Readonly<
  Record<RiceIndex, readonly RiceForecastPoint["cadence"][]>
> = {
  kp: ["1h", "3h"],
  dst: ["1h", "3h"],
  ae: ["1h", "3h"],
  boyle: ["10min"],
};
const MODELS: readonly RiceForecastPoint["model"][] = [
  "boyle",
  "ram",
  "newell",
];

type Row = Record<string, unknown>;

function record(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

function isIndex(value: unknown): value is RiceIndex {
  return INDICES.includes(value as RiceIndex);
}

/** A stored row, or null when any field is one Postgres would never return. */
function point(
  value: unknown,
): { index: RiceIndex; point: RiceForecastPoint } | null {
  const row = record(value);
  if (!row || !isIndex(row.index)) return null;
  const index = row.index;
  const cadence = row.cadence as RiceForecastPoint["cadence"];
  const model = row.model as RiceForecastPoint["model"];
  if (!CADENCES[index].includes(cadence)) return null;
  if (!MODELS.includes(model) || (index === "boyle" && model !== "boyle")) {
    return null;
  }
  const issuedMs = parseUtcInstant(row.issued_at);
  const validMs = parseUtcInstant(row.valid_at);
  if (issuedMs === null || validMs === null) return null;
  if (typeof row.value !== "number" || !Number.isFinite(row.value)) return null;
  return {
    index,
    point: {
      cadence,
      model,
      issuedAt: new Date(issuedMs).toISOString(),
      validAt: new Date(validMs).toISOString(),
      value: row.value,
    },
  };
}

function order(a: RiceForecastPoint, b: RiceForecastPoint): number {
  const rank = (p: RiceForecastPoint) =>
    ["1h", "3h", "10min"].indexOf(p.cadence) * MODELS.length +
    MODELS.indexOf(p.model);
  return rank(a) - rank(b) || a.validAt.localeCompare(b.validAt);
}

/** "N min" under two hours, otherwise "X.X h". */
function age(ms: number): string {
  const minutes = ms / 60_000;
  return minutes < 120
    ? `${Math.floor(minutes)} min`
    : `${(minutes / 60).toFixed(1)} h`;
}

export function adaptRiceForecasts(
  value: unknown,
  policy: SolarSourcePolicy,
): AdaptedProduct<RiceForecasts> {
  if (!Array.isArray(value)) {
    throw new SolarValidationError(
      "Rice forecast store answer must be a row list",
    );
  }
  if (value.length === 0) {
    throw new SolarValidationError(
      "The Propulse store holds no Rice forecast yet",
      "empty",
    );
  }

  const byIndex: Record<RiceIndex, RiceForecastPoint[]> = {
    kp: [],
    dst: [],
    ae: [],
    boyle: [],
  };
  let dropped = 0;
  for (const raw of value) {
    const parsed = point(raw);
    if (parsed === null) dropped += 1;
    else byIndex[parsed.index].push(parsed.point);
  }

  // Every issuedAt is a toISOString() value, so text order is time order.
  const newestOf = (points: readonly RiceForecastPoint[]) =>
    points.reduce<string | null>(
      (newest, p) =>
        newest === null || p.issuedAt > newest ? p.issuedAt : newest,
      null,
    );
  const newest = newestOf(INDICES.flatMap((index) => byIndex[index]));
  if (newest === null) {
    throw new SolarValidationError(
      `None of the ${value.length} stored Rice rows is usable`,
    );
  }

  const warnings: string[] = [];
  if (value.length >= policy.maxRows) {
    warnings.push(
      `Read the ${policy.maxRows}-row cap; some forecasts may be missing`,
    );
  }
  if (dropped > 0) {
    warnings.push(
      `Dropped ${dropped} malformed row${dropped === 1 ? "" : "s"}`,
    );
  }
  const missing = INDICES.filter((index) => byIndex[index].length === 0);
  if (missing.length > 0) {
    warnings.push(`No stored forecast: ${missing.join(", ")}`);
  }
  const now = Date.now();
  const stale = INDICES.flatMap((index) => {
    const indexNewest = newestOf(byIndex[index]);
    if (indexNewest === null) return [];
    const ageMs = now - Date.parse(indexNewest);
    return ageMs > policy.softTtlMs ? [`${index} ${age(ageMs)} old`] : [];
  });
  if (stale.length > 0) {
    warnings.push(
      `Stale after ${policy.softTtlMs / 60_000} min: ${stale.join(", ")}`,
    );
  }

  for (const index of INDICES) byIndex[index].sort(order);
  return {
    data: {
      issuedAt: newest,
      staleAfterSeconds: policy.softTtlMs / 1_000,
      ...byIndex,
    },
    observedAt: newest,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
