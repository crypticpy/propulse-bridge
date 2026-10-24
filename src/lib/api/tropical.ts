/**
 * Tropical cyclone API client
 * Fetches active tropical systems from NHC via our edge proxy
 */

import { FeedHttpError } from "./feedHttpError";
import {
  providerRecord,
  providerHasError,
  providerNumber,
} from "./providerEnvelope";
import { parseUtcInstant } from "../solar/normalization";

const FEED = "Tropical cyclones";

/** Saffir-Simpson category or tropical designation */
export type StormCategory =
  | "TD" // Tropical Depression
  | "TS" // Tropical Storm
  | "1" // Category 1
  | "2" // Category 2
  | "3" // Category 3
  | "4" // Category 4
  | "5"; // Category 5

/** Which agency tracks the system. The wire response carries two lists;
 * the client's overlay model stamps each storm with its origin (#4432). */
export type StormAgency = "NHC" | "JTWC";

/** Forecast track point; missing readings remain explicit unknowns. */
export interface ForecastPoint {
  lat: number | null;
  lon: number | null;
  time: string | null;
  maxWind: number | null; // knots
  category: StormCategory | null;
}

/** NHC advisory/download metadata, including unavailable individual fields. */
export type NhcProduct = Record<string, string | null>;

/** Shared API and client contract. Null means the provider reported unknown;
 * it never means zero wind, an equatorial position or a guessed category. */
export interface TropicalCyclone {
  id: string | null;
  binNumber?: string | null;
  name: string | null;
  classification?: string | null;
  basin: "atlantic" | "pacific" | null;
  category: StormCategory | null;
  lat: number | null;
  lon: number | null;
  latitudeText?: string | null;
  longitudeText?: string | null;
  maxWind: number | null; // knots
  minPressure: number | null; // mb
  movement: string | null;
  movementDirection?: number | null; // degrees from true north
  movementSpeed?: number | null; // mph
  forecastTrack: ForecastPoint[] | null;
  lastUpdate: string | null;
  nhcProducts?: Record<string, NhcProduct | null>;
  /** Stamped by the client's overlay model; absent means the NHC list. */
  agency?: StormAgency;
}

/** JTWC basin designation for a tracked system */
export type JtwcBasin = "wpac" | "io" | "shem";

/** A JTWC-tracked system (West Pacific / Indian Ocean / S. Hemisphere) */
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

/** Response shape from our edge proxy */
interface TropicalResponse {
  activeStorms: TropicalCyclone[];
  jtwc?: JtwcCyclone[];
  jtwcAvailable?: boolean;
  nhcPartial?: boolean;
  nhcDiagnostics?: NhcDiagnostics;
}

/** Everything one fetch of /api/atmos/tropical yields */
export interface TropicalSummary {
  activeStorms: TropicalCyclone[];
  jtwc: JtwcCyclone[];
  jtwcAvailable: boolean;
  nhcPartial?: boolean;
  nhcDiagnostics?: NhcDiagnostics;
}

/** Thresholds are in knots (NHC Saffir–Simpson scale). */
export function windToCategory(wind: number | null): StormCategory | null {
  if (wind === null) return null;
  if (wind >= 137) return "5";
  if (wind >= 113) return "4";
  if (wind >= 96) return "3";
  if (wind >= 83) return "2";
  if (wind >= 64) return "1";
  return wind >= 34 ? "TS" : "TD";
}

// Null is an authoritative unknown, so it must not fall through to an alias.
// Camel-case numeric positions are in the current capture; underscores are
// the spelling in the 2019 PDF. Textual positions are compatibility inputs.
function field(raw: Record<string, unknown>, ...names: string[]): unknown {
  for (const name of names) if (raw[name] !== undefined) return raw[name];
  return undefined;
}
function nullableNumber(value: unknown, min: number, max = Infinity): boolean {
  return (
    value === null ||
    (providerNumber(value) && Number(value) >= min && Number(value) <= max)
  );
}
function nullableText(value: unknown): boolean {
  return (
    value === null || (typeof value === "string" && value.trim().length > 0)
  );
}
function nullableTime(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "string" && parseUtcInstant(value) !== null)
  );
}
function numberOrNull(value: unknown): number | null {
  return value == null ? null : Number(value);
}
function textOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

/** Declared NHC product containers. Geometry arrays are compatibility input
 * only for the top-level forecastTrack; metadata dictionaries stay objects. */
const PRODUCT_SHAPES = {
  publicAdvisory: "object",
  forecastAdvisory: "object",
  windSpeedProbabilities: "object",
  forecastDiscussion: "object",
  forecastGraphics: "object",
  forecastTrack: "object_or_geometry",
  windWatchesWarnings: "object",
  trackCone: "object",
  initialWindExtent: "object",
  forecastWindRadiiGIS: "object",
  bestTrackGIS: "object",
  earliestArrivalTimeTSWindsGIS: "object",
  mostLikelyTimeTSWindsGIS: "object",
  windSpeedProbabilitiesGIS: "object",
  stormSurgeWatchWarningGIS: "object",
  potentialStormSurgeFloodingGIS: "object",
  // Additional current-field census from the Oct 4 recorded response.
  peakSurgeKML: "object",
} as const;

export interface NhcRefusal {
  stormId: string | null;
  field: string;
  problem: string;
}
export type NhcStormResult =
  { storm: TropicalCyclone } | { refused: NhcRefusal };
export interface NhcDiagnostics {
  refusedCount: number;
  reasons: { field: string; problem: string; count: number }[];
  refusals: NhcRefusal[];
}

/** One operator vocabulary for every diagnostics reader. Codes remain in the
 * response and log; product metadata and forecast-point paths inherit their
 * parent description instead of exposing schema spellings to an operator. */
const NHC_DIAGNOSTIC_FIELD_WORDS: Readonly<Record<string, string>> = {
  storm: "storm details",
  id: "storm identifier",
  binNumber: "storm identifier",
  name: "storm name",
  classification: "storm classification",
  basin: "storm region",
  category: "storm category",
  intensity: "intensity",
  maxWind: "intensity",
  pressure: "pressure",
  minPressure: "pressure",
  lastUpdate: "last update",
  advisoryDate: "last update",
  movement: "storm movement",
  movementDir: "movement direction",
  movementDirection: "movement direction",
  movementSpeed: "movement speed",
  lat: "storm position",
  latitude: "storm position",
  latitudeText: "storm position",
  latitudeNumeric: "storm position",
  latitude_numeric: "storm position",
  lon: "storm position",
  longitude: "storm position",
  longitudeText: "storm position",
  longitudeNumeric: "storm position",
  longitude_numeric: "storm position",
  nhcProducts: "advisory products",
  publicAdvisory: "advisory text",
  forecastAdvisory: "forecast advisory",
  windSpeedProbabilities: "wind probabilities",
  forecastDiscussion: "forecast discussion",
  forecastGraphics: "forecast graphics",
  forecastTrack: "forecast track",
  forecast: "forecast track",
  windWatchesWarnings: "wind watches and warnings",
  trackCone: "forecast cone",
  initialWindExtent: "current wind extent",
  forecastWindRadiiGIS: "forecast wind extent",
  bestTrackGIS: "observed storm track",
  earliestArrivalTimeTSWindsGIS: "earliest arrival of tropical storm winds",
  mostLikelyTimeTSWindsGIS: "likely arrival of tropical storm winds",
  windSpeedProbabilitiesGIS: "wind probability map",
  stormSurgeWatchWarningGIS: "storm surge watches and warnings",
  potentialStormSurgeFloodingGIS: "potential storm surge flooding",
  peakSurgeKML: "peak storm surge",
};

export function nhcDiagnosticFieldWords(field: string): string {
  const path = field.startsWith("nhcProducts.")
    ? field.slice("nhcProducts.".length)
    : field;
  const parent = path.split(".")[0].split("[")[0];
  return Object.hasOwn(NHC_DIAGNOSTIC_FIELD_WORDS, parent)
    ? NHC_DIAGNOSTIC_FIELD_WORDS[parent]
    : "an unrecognised field";
}

/** The same refusal sentence on lists, sidebars and map layer-status readers. */
export function nhcRefusalWords(diagnostics: NhcDiagnostics): string {
  const reasons = diagnostics.reasons
    .map(
      (reason) =>
        `invalid value for ${nhcDiagnosticFieldWords(reason.field)} (${reason.count})`,
    )
    .join(", ");
  return `NHC refused ${diagnostics.refusedCount} ${diagnostics.refusedCount === 1 ? "storm" : "storms"}: ${reasons}.`;
}

function selectedField(
  raw: Record<string, unknown>,
  ...names: string[]
): string {
  return names.find((name) => raw[name] !== undefined) ?? names[0];
}

/** One normalization path for the edge API and the client's raw compatibility
 * input. Nullable inventory: NHC Tropical Cyclone Status JSON File Reference,
 * pp. 2–14: https://www.nhc.noaa.gov/productexamples/NHC_Tropical_Cyclone_Status_JSON_File_Reference.pdf
 * The document uses null for unavailable scalar, object and nested values.
 * Missing required identity/reading fields or invalid present values remain
 * malformed rows; the feed caller isolates them from valid siblings. */
export function normalizeNhcStorm(raw: unknown): NhcStormResult {
  const stormId = providerRecord(raw)
    ? ([raw.id, raw.binNumber].find(
        (value) => typeof value === "string" && value.trim(),
      ) ?? null)
    : null;
  const refuse = (field: string, problem: string): { refused: NhcRefusal } => ({
    refused: {
      stormId: typeof stormId === "string" ? stormId : null,
      field,
      problem,
    },
  });
  if (!providerRecord(raw)) return refuse("storm", "expected_record");
  if (providerHasError(raw)) return refuse("storm", "provider_error");
  const id = field(raw, "id", "binNumber");
  const lat = field(
    raw,
    "lat",
    "latitudeNumeric",
    "latitude_numeric",
    "latitude",
  );
  const lon = field(
    raw,
    "lon",
    "longitudeNumeric",
    "longitude_numeric",
    "longitude",
  );
  const wind = field(raw, "maxWind", "intensity");
  const pressure = field(raw, "minPressure", "pressure") ?? null;
  const updated = field(raw, "lastUpdate", "advisoryDate");
  const direction = field(raw, "movementDirection", "movementDir") ?? null;
  const speed = raw.movementSpeed ?? null;
  type Check = [string, unknown, (value: unknown) => boolean, string];
  const checks: Check[] = [
    [
      selectedField(raw, "id", "binNumber"),
      id,
      nullableText,
      "expected_text_or_null",
    ],
    ["name", raw.name, nullableText, "expected_text_or_null"],
    [
      selectedField(
        raw,
        "lat",
        "latitudeNumeric",
        "latitude_numeric",
        "latitude",
      ),
      lat,
      (value) => nullableNumber(value, -90, 90),
      "expected_number_or_null",
    ],
    [
      selectedField(
        raw,
        "lon",
        "longitudeNumeric",
        "longitude_numeric",
        "longitude",
      ),
      lon,
      (value) => nullableNumber(value, -180, 180),
      "expected_number_or_null",
    ],
    [
      selectedField(raw, "maxWind", "intensity"),
      wind,
      (value) => nullableNumber(value, 0),
      "expected_number_or_null",
    ],
    [
      selectedField(raw, "lastUpdate", "advisoryDate"),
      updated,
      nullableTime,
      "expected_utc_instant_or_null",
    ],
  ];
  // Check every present alias, even when the canonical spelling is also
  // present. In particular a valid numeric position cannot hide bad text.
  for (const name of [
    "id",
    "binNumber",
    "classification",
    "movement",
    "latitude",
    "longitude",
    "latitudeText",
    "longitudeText",
  ])
    if (raw[name] !== undefined)
      checks.push([name, raw[name], nullableText, "expected_text_or_null"]);
  for (const [names, min, max] of [
    [["lat", "latitudeNumeric", "latitude_numeric"], -90, 90],
    [["lon", "longitudeNumeric", "longitude_numeric"], -180, 180],
    [["maxWind", "intensity", "movementSpeed"], 0, Infinity],
    [["minPressure", "pressure"], Number.MIN_VALUE, Infinity],
    [["movementDirection", "movementDir"], 0, 360],
  ] as const)
    for (const name of names)
      if (raw[name] !== undefined)
        checks.push([
          name,
          raw[name],
          (value) => nullableNumber(value, min, max),
          "expected_number_or_null",
        ]);
  for (const name of ["lastUpdate", "advisoryDate"])
    if (raw[name] !== undefined)
      checks.push([
        name,
        raw[name],
        nullableTime,
        "expected_utc_instant_or_null",
      ]);
  if (raw.basin !== undefined)
    checks.push([
      "basin",
      raw.basin,
      (value) => value === null || value === "atlantic" || value === "pacific",
      "expected_basin_or_null",
    ]);
  if (raw.category !== undefined)
    checks.push([
      "category",
      raw.category,
      (value) =>
        value === null ||
        (typeof value === "string" &&
          ["TD", "TS", "1", "2", "3", "4", "5"].includes(value)),
      "expected_category_or_null",
    ]);
  for (const [name, value, valid, problem] of checks)
    if (!valid(value)) return refuse(name, problem);

  const admitProduct = (
    name: string,
    product: unknown,
  ): { product: NhcProduct | null } | { refused: NhcRefusal } => {
    if (product === null) return { product: null };
    if (!providerRecord(product))
      return refuse(name, "expected_object_or_null");
    if (providerHasError(product)) return refuse(name, "provider_error");
    const output: NhcProduct = {};
    for (const [key, value] of Object.entries(product)) {
      const path = `${name}.${key}`;
      if (value !== null && typeof value !== "string")
        return refuse(path, "expected_string_or_null");
      if (
        value !== null &&
        /^(issuance|fileUpdateTime)$/.test(key) &&
        !nullableTime(value)
      )
        return refuse(path, "expected_utc_instant_or_null");
      if (
        value !== null &&
        /^(url|.*File.*)$/.test(key) &&
        !/^https:\/\//.test(value)
      )
        return refuse(path, "expected_https_url_or_null");
      output[key] = value;
    }
    return { product: output };
  };
  const products: Record<string, NhcProduct | null> = {};
  const productsInput = raw.nhcProducts;
  if (productsInput !== undefined && !providerRecord(productsInput))
    return refuse("nhcProducts", "expected_object");
  for (const [name, shape] of Object.entries(PRODUCT_SHAPES)) {
    const product =
      productsInput === undefined
        ? raw[name]
        : (productsInput as Record<string, unknown>)[name];
    if (product === undefined) continue;
    if (
      Array.isArray(product) &&
      shape === "object_or_geometry" &&
      productsInput === undefined
    )
      continue;
    const result = admitProduct(name, product);
    if ("refused" in result) return result;
    products[name] = result.product;
  }

  const trackName = selectedField(raw, "forecastTrack", "forecast");
  const track = raw[trackName];
  const forecastTrack: ForecastPoint[] | null = track === null ? null : [];
  if (Array.isArray(track)) {
    for (const [index, point] of track.entries()) {
      const path = `${trackName}[${index}]`;
      if (!providerRecord(point)) return refuse(path, "expected_record");
      if (providerHasError(point)) return refuse(path, "provider_error");
      const pointChecks: Check[] = [
        [
          selectedField(
            point,
            "lat",
            "latitudeNumeric",
            "latitude_numeric",
            "latitude",
          ),
          field(
            point,
            "lat",
            "latitudeNumeric",
            "latitude_numeric",
            "latitude",
          ),
          (value) => nullableNumber(value, -90, 90),
          "expected_number_or_null",
        ],
        [
          selectedField(
            point,
            "lon",
            "longitudeNumeric",
            "longitude_numeric",
            "longitude",
          ),
          field(
            point,
            "lon",
            "longitudeNumeric",
            "longitude_numeric",
            "longitude",
          ),
          (value) => nullableNumber(value, -180, 180),
          "expected_number_or_null",
        ],
        [
          selectedField(point, "maxWind", "intensity"),
          field(point, "maxWind", "intensity"),
          (value) => nullableNumber(value, 0),
          "expected_number_or_null",
        ],
        [
          selectedField(point, "time", "dateTime"),
          field(point, "time", "dateTime"),
          nullableTime,
          "expected_utc_instant_or_null",
        ],
      ];
      for (const [name, value, valid, problem] of pointChecks)
        if (!valid(value)) return refuse(`${path}.${name}`, problem);
      const maxWind = numberOrNull(pointChecks[2][1]);
      forecastTrack!.push({
        lat: numberOrNull(pointChecks[0][1]),
        lon: numberOrNull(pointChecks[1][1]),
        maxWind,
        time: textOrNull(pointChecks[3][1]),
        category: windToCategory(maxWind),
      });
    }
  } else if (track !== undefined && track !== null) {
    const result = admitProduct(trackName, track);
    if ("refused" in result) return result;
    if (
      !providerRecord(track) ||
      !["zipFile", "kmzFile"].some((key) => key in track)
    )
      return refuse(trackName, "expected_forecast_download_or_geometry");
  }

  const maxWind = numberOrNull(wind);
  const identity = textOrNull(id);
  const binNumber = textOrNull(raw.binNumber);
  const movement =
    raw.movement !== undefined
      ? textOrNull(raw.movement)
      : direction !== null && speed !== null
        ? `${direction}° at ${speed} mph`
        : null;
  return {
    storm: {
      id: identity,
      binNumber,
      name: textOrNull(raw.name),
      classification: textOrNull(raw.classification),
      basin:
        raw.basin === "atlantic" || raw.basin === "pacific"
          ? raw.basin
          : identity !== null
            ? /^al/i.test(identity) || /^at/i.test(identity)
              ? "atlantic"
              : "pacific"
            : binNumber !== null
              ? /^at/i.test(binNumber)
                ? "atlantic"
                : "pacific"
              : null,
      category: windToCategory(maxWind),
      lat: numberOrNull(lat),
      lon: numberOrNull(lon),
      latitudeText: textOrNull(field(raw, "latitudeText", "latitude")),
      longitudeText: textOrNull(field(raw, "longitudeText", "longitude")),
      maxWind,
      minPressure: numberOrNull(pressure),
      movement,
      movementDirection: numberOrNull(direction),
      movementSpeed: numberOrNull(speed),
      forecastTrack,
      lastUpdate: textOrNull(updated),
      nhcProducts: products,
    },
  };
}

function parseNHCResponse(data: unknown): TropicalCyclone[] {
  const items = Array.isArray(data)
    ? data
    : providerRecord(data)
      ? data.activeStorms
      : null;
  if (providerHasError(data) || !Array.isArray(items)) return [];
  return items
    .map(normalizeNhcStorm)
    .flatMap((result) => ("storm" in result ? [result.storm] : []));
}

const EMPTY_SUMMARY: TropicalSummary = {
  activeStorms: [],
  jtwc: [],
  jtwcAvailable: false,
};

/** Failed NHC admission retains its named refusals without becoming an empty feed. */
export class TropicalFeedHttpError extends FeedHttpError {
  constructor(
    status: number,
    readonly nhcDiagnostics?: NhcDiagnostics,
  ) {
    super(FEED, status);
  }
}

function diagnosticFields(
  data: unknown,
): Pick<TropicalSummary, "nhcPartial" | "nhcDiagnostics"> {
  if (!providerRecord(data) || !data.nhcDiagnostics) return {};
  return {
    nhcPartial: data.nhcPartial === true,
    nhcDiagnostics: data.nhcDiagnostics as NhcDiagnostics,
  };
}

/**
 * Fetch active tropical cyclones (NHC + JTWC) from our edge proxy in a
 * single request.
 */
export async function fetchTropicalSummary(
  signal?: AbortSignal,
): Promise<TropicalSummary> {
  const res = await fetch("/api/atmos/tropical", { signal });
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    if (!res.ok) throw new TropicalFeedHttpError(res.status);
    throw new FeedHttpError(FEED, res.status, "sent an unreadable body");
  }

  const diagnostics = diagnosticFields(data);
  // A failed request still rejects, but preserves the reason for the failure.
  if (!res.ok)
    throw new TropicalFeedHttpError(res.status, diagnostics.nhcDiagnostics);

  // If our proxy already normalized the data
  if (
    data &&
    typeof data === "object" &&
    "activeStorms" in (data as Record<string, unknown>)
  ) {
    const resp = data as TropicalResponse;
    return {
      activeStorms: parseNHCResponse(resp),
      jtwc: Array.isArray(resp.jtwc) ? resp.jtwc : [],
      jtwcAvailable: resp.jtwcAvailable === true,
      ...diagnostics,
    };
  }

  // Otherwise parse raw NHC response
  return {
    ...EMPTY_SUMMARY,
    activeStorms: parseNHCResponse(data),
    ...diagnostics,
  };
}
