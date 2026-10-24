import type { SolarSourceId } from "./contracts";

export type SolarSourceGroup = "now" | "impacts" | "forecast" | "details";
export type SolarCriticality = "critical" | "supporting" | "optional";

/**
 * What one normalized field is measured in: the SI or conventional
 * space-weather unit of a number, or what a non-numeric field holds.
 */
export type SolarFieldUnit =
  | "nT"
  | "km/s"
  | "cm^-3"
  | "K"
  | "sfu"
  | "MHz"
  | "W/m^2"
  /** Particle flux unit: particles cm^-2 s^-1 sr^-1. */
  | "pfu"
  /** 10^16 electrons/m^2 along a vertical column. */
  | "TECU"
  | "deg"
  /** Millionths of the visible solar hemisphere (sunspot group area). */
  | "MSH"
  /** Gigawatts. */
  | "GW"
  /** Kilovolts (the Boyle polar-cap potential). */
  | "kV"
  /** Seconds. */
  | "s"
  /** A whole number of things (sunspots, flares). */
  | "count"
  /** Image pixels, from the frame's top-left corner where it is a position. */
  | "px"
  | "%"
  | "Kp index (dimensionless)"
  | "Hp60 index (dimensionless)"
  | "ap index (2 nT units)"
  | "sunspot number (dimensionless)"
  | "NOAA scale level (0-5)"
  | "GOES flare class"
  | "UTC ISO 8601"
  | "UTC month (YYYY-MM)"
  | "identifier"
  /** true or false. */
  | "boolean"
  | "text";

/**
 * The unit of every field in a route's normalized `data`, keyed by path:
 * `.` between object keys and `[]` for each array element, so `"[].kp"` is
 * the `kp` of every row and `"forecast[].date"` the `date` of every
 * forecast day.
 */
export type SolarFieldUnits = Readonly<Record<string, SolarFieldUnit>>;

export interface SolarSourcePolicy {
  id: SolarSourceId;
  label: string;
  provider: string;
  product: string;
  endpoint: `/api/solar/${string}`;
  sourceUrl: string;
  softTtlMs: number;
  hardTtlMs: number;
  refetchMs: number;
  requestDeadlineMs: number;
  retries: number;
  maxRows: number;
  /** Maximum bytes accepted from the provider before normalization. */
  maxUpstreamBytes: number;
  /** Maximum bytes serialized in the compact same-origin envelope. */
  maxBytes: number;
  criticality: SolarCriticality;
  group: SolarSourceGroup;
  /** Snapshot products can be current even when their newest event is old. */
  freshnessBasis?: "observedAt" | "fetchedAt";
  /** Unit of every normalized output field. */
  units: SolarFieldUnits;
  /** The `units` path of the observation time the envelope's `observedAt` comes from. */
  observedAtField: string;
  /**
   * Where `observedAt` comes from when the provider answers successfully
   * with nothing to report (no bulletins, no CMEs, no flares this week), so
   * `observedAtField` holds no value. `"fetchedAt"`: the time that empty
   * answer was fetched, the envelope's `fetchedAt`. Absent: such an answer is
   * a typed failure, never an envelope. Like `observedAtField`, this
   * describes the policy's own upstream; a fallback (`source.fallback` in
   * the envelope) that dates its answers differently is documented in
   * docs/solar/PROVIDER-CONTRACTS.md.
   */
  observedAtWhenEmpty?: "fetchedAt";
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How many days of analyses `/api/solar/cme` asks each upstream for (DONKI's
 * startDate/endDate, the archive snapshot's span). The wall's empty-list
 * wording derives from it, so the two can never drift (#2225).
 */
export const CME_ANALYSIS_WINDOW_DAYS = 14;

/**
 * How many days of CME activities `/api/solar/cme-arrivals` asks DONKI's
 * `CME` endpoint for (DESIGN.md §J7). Most CMEs reach Earth in one to four
 * days; a week also covers a slow one (about 6 days at 300 km/s).
 */
export const CME_ARRIVALS_WINDOW_DAYS = 7;

/**
 * How many hours of flares `/api/solar/flare-locations` serves, by peak time
 * (DESIGN.md §J7). Flare markers run on the event clock, which the Solar
 * Pulse timeline scrubs back 48 h (§G1, §G3); NOAA's lists hold 7 days.
 */
export const FLARE_LOCATIONS_WINDOW_HOURS = 48;

const MAGNETOMETER_UNITS: SolarFieldUnits = {
  "[].time_tag": "UTC ISO 8601",
  "[].bz_gsm": "nT",
  "[].by_gsm": "nT",
  "[].bt": "nT",
};

const XRAY_UNITS: SolarFieldUnits = {
  "[].time_tag": "UTC ISO 8601",
  "[].flux": "W/m^2",
  "[].energy": "text",
  "[].satellite": "identifier",
};

function policy(
  value: Omit<SolarSourcePolicy, "requestDeadlineMs" | "retries"> &
    Partial<Pick<SolarSourcePolicy, "requestDeadlineMs" | "retries">>,
): SolarSourcePolicy {
  return { requestDeadlineMs: 8_000, retries: 2, ...value };
}

/** A 3D Sun frame's fields (sdo-sun3d-frame, goes-suvi-sun3d-frame): one object, kept once in the app entry. */
const SUN3D_FRAME_UNITS: SolarFieldUnits = {
  product: "identifier",
  url: "text",
  observedAt: "UTC ISO 8601",
  source: "text",
  sizePx: "px",
  diskX: "px",
  diskY: "px",
  diskR: "px",
  b0: "deg",
  l0: "deg",
};

export const SOLAR_SOURCE_POLICIES: Record<
  SolarSourceId,
  SolarSourcePolicy
> = {
  "noaa-k-index": policy({
    id: "noaa-k-index",
    label: "Planetary Kp",
    provider: "NOAA SWPC",
    product: "3-hour observed, estimated, and predicted planetary Kp",
    endpoint: "/api/solar/k-index",
    sourceUrl:
      "https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 2 * MINUTE,
    maxRows: 72,
    maxUpstreamBytes: 96_000,
    maxBytes: 48_000,
    criticality: "critical",
    group: "now",
    // The timestamp identifies the start of a three-hour Kp bucket. Treat the
    // endpoint as a current snapshot so valid late-bucket estimates survive.
    freshnessBasis: "fetchedAt",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].kp": "Kp index (dimensionless)",
      "[].kind": "text",
      "[].noaa_scale": "text",
      "[].a_running": "ap index (2 nT units)",
    },
    observedAtField: "[].time_tag",
  }),
  "gfz-kp": policy({
    id: "gfz-kp",
    label: "GFZ Kp / Ap / Hp",
    provider: "GFZ Potsdam",
    product: "Authoritative Kp, Ap, and Hp60 geomagnetic indices",
    endpoint: "/api/solar/kp-gfz",
    sourceUrl: "https://kp.gfz.de/app/json/",
    softTtlMs: 30 * MINUTE,
    hardTtlMs: 4 * HOUR,
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 12_000,
    maxRows: 1,
    maxUpstreamBytes: 96_000,
    maxBytes: 8_000,
    criticality: "supporting",
    group: "now",
    // Bucket start times can sit hours behind wall clock; age the snapshot
    // by fetch time so a valid late-bucket Kp is not treated as expired.
    freshnessBasis: "fetchedAt",
    units: {
      "kp.value": "Kp index (dimensionless)",
      "kp.time_tag": "UTC ISO 8601",
      "kp.status": "text",
      "ap.value": "ap index (2 nT units)",
      "ap.time_tag": "UTC ISO 8601",
      "ap.status": "text",
      "hp60.value": "Hp60 index (dimensionless)",
      "hp60.time_tag": "UTC ISO 8601",
      "hp60.status": "text",
      "license": "text",
      "attribution": "text",
    },
    observedAtField: "kp.time_tag",
  }),
  "noaa-solar-flux": policy({
    id: "noaa-solar-flux",
    label: "Solar flux",
    provider: "NOAA SWPC",
    product: "Observed 10.7 cm radio flux",
    endpoint: "/api/solar/flux",
    sourceUrl: "https://services.swpc.noaa.gov/json/f107_cm_flux.json",
    // Penticton reports three times a day (17Z, 20Z, 22Z), so the newest
    // reading is up to 19 h old every night. An 8 h soft TTL marked the flux
    // stale for roughly 11 h of every day (06Z to 17Z). 21 h clears the gap
    // with two hours of publication slack while still surfacing a stalled
    // provider before the next scheduled reading.
    softTtlMs: 21 * HOUR,
    hardTtlMs: 36 * HOUR,
    refetchMs: 4 * HOUR,
    maxRows: 45,
    maxUpstreamBytes: 256_000,
    maxBytes: 32_000,
    criticality: "critical",
    group: "now",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].flux": "sfu",
      "[].frequency": "MHz",
      "[].schedule": "text",
    },
    observedAtField: "[].time_tag",
  }),
  "noaa-magnetometer": policy({
    id: "noaa-magnetometer",
    label: "Interplanetary magnetic field",
    provider: "NOAA SWPC",
    product: "RTSW one-minute IMF Bz, By, and Bt",
    endpoint: "/api/solar/magnetometer",
    sourceUrl: "https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json",
    softTtlMs: 15 * MINUTE,
    hardTtlMs: HOUR,
    refetchMs: 2 * MINUTE,
    maxRows: 90,
    maxUpstreamBytes: 2_000_000,
    maxBytes: 64_000,
    criticality: "critical",
    group: "now",
    units: MAGNETOMETER_UNITS,
    observedAtField: "[].time_tag",
  }),
  "noaa-magnetometer-24h": policy({
    id: "noaa-magnetometer-24h",
    label: "IMF Bz, By, and Bt (24 h)",
    provider: "NOAA SWPC",
    product: "RTSW one-minute IMF Bz, By, and Bt, retained for 24 hours",
    endpoint: "/api/solar/magnetometer-24h",
    sourceUrl: "https://services.swpc.noaa.gov/json/rtsw/rtsw_mag_1m.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 12_000,
    maxRows: 1_600,
    maxUpstreamBytes: 2_500_000,
    maxBytes: 200_000,
    criticality: "supporting",
    group: "details",
    units: MAGNETOMETER_UNITS,
    observedAtField: "[].time_tag",
  }),
  "noaa-probabilities": policy({
    id: "noaa-probabilities",
    label: "Solar-event probabilities",
    provider: "NOAA SWPC",
    product: "One-day flare and >=10 MeV proton probabilities",
    endpoint: "/api/solar/probabilities",
    sourceUrl: "https://services.swpc.noaa.gov/json/solar_probabilities.json",
    softTtlMs: 36 * HOUR,
    hardTtlMs: 3 * DAY,
    refetchMs: 4 * HOUR,
    maxRows: 1,
    maxUpstreamBytes: 64_000,
    maxBytes: 8_000,
    criticality: "supporting",
    group: "forecast",
    units: {
      "issue_time": "UTC ISO 8601",
      "horizon": "text",
      "c_class": "%",
      "m_class": "%",
      "x_class": "%",
      "proton_10mev": "%",
    },
    observedAtField: "issue_time",
  }),
  "noaa-sunspots": policy({
    id: "noaa-sunspots",
    label: "Solar cycle",
    provider: "NOAA SWPC",
    product: "Monthly observed sunspot number",
    endpoint: "/api/solar/sunspots",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/solar-cycle/sunspots.json",
    softTtlMs: 65 * DAY,
    hardTtlMs: 120 * DAY,
    refetchMs: DAY,
    maxRows: 36,
    maxUpstreamBytes: 750_000,
    maxBytes: 32_000,
    criticality: "optional",
    group: "details",
    units: {
      "[].time_tag": "UTC month (YYYY-MM)",
      "[].ssn": "sunspot number (dimensionless)",
    },
    observedAtField: "[].time_tag",
  }),
  "noaa-solar-cycle": policy({
    id: "noaa-solar-cycle",
    label: "Smoothed sunspot number",
    provider: "NOAA SWPC",
    product:
      "Observed and predicted 13-month smoothed sunspot number (SILSO v2.0)",
    endpoint: "/api/solar/solar-cycle",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/solar-cycle/observed-solar-cycle-indices.json",
    // `observedAt` is the close of the newest observed month, so 40 days is
    // one monthly issue plus a week of slack. A year-old table still carries
    // predictions for today, which beats the bundled climatology.
    softTtlMs: 40 * DAY,
    hardTtlMs: 365 * DAY,
    refetchMs: DAY,
    retries: 1,
    // 1996-01 on: 420 months through SWPC's 2030-12 prediction on 2026-09-14.
    maxRows: 600,
    // The observed file was 512,287 bytes on 2026-09-14; about twice that.
    maxUpstreamBytes: 1_048_576,
    // 420 months serialize to about 24 KB; 600 at the widest values fit.
    maxBytes: 40_000,
    criticality: "optional",
    group: "details",
    units: {
      "id": "identifier",
      "asOf": "UTC month (YYYY-MM)",
      "months[].month": "UTC month (YYYY-MM)",
      "months[].smoothedV2": "sunspot number (dimensionless)",
      "months[].kind": "text",
    },
    observedAtField: "asOf",
  }),
  "noaa-xray": policy({
    id: "noaa-xray",
    label: "GOES X-ray flux",
    provider: "NOAA SWPC",
    product: "GOES 0.1–0.8 nm X-ray flux",
    endpoint: "/api/solar/xray",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/xrays-6-hour.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 2 * MINUTE,
    maxRows: 120,
    maxUpstreamBytes: 1_000_000,
    maxBytes: 64_000,
    criticality: "critical",
    group: "now",
    units: XRAY_UNITS,
    observedAtField: "[].time_tag",
  }),
  "noaa-xray-24h": policy({
    id: "noaa-xray-24h",
    label: "GOES X-ray flux (24 h)",
    provider: "NOAA SWPC",
    product: "GOES 0.1–0.8 nm X-ray flux, retained for 24 hours",
    endpoint: "/api/solar/xray-24h",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/xrays-1-day.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 12_000,
    maxRows: 1_600,
    maxUpstreamBytes: 1_200_000,
    // `observedAt` is the newest *valid* sample; GOES electron contamination
    // drops the newest minutes, so a day-long series must stay usable while
    // the feed keeps answering rather than hard-expiring with its tail.
    freshnessBasis: "fetchedAt",
    maxBytes: 220_000,
    criticality: "supporting",
    group: "details",
    units: XRAY_UNITS,
    observedAtField: "[].time_tag",
  }),
  "noaa-protons": policy({
    id: "noaa-protons",
    label: "GOES proton flux",
    provider: "NOAA SWPC",
    product: "GOES integral proton flux >=10 MeV",
    endpoint: "/api/solar/protons",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/integral-protons-1-day.json",
    softTtlMs: 15 * MINUTE,
    hardTtlMs: HOUR,
    refetchMs: 2 * MINUTE,
    maxRows: 120,
    maxUpstreamBytes: 1_500_000,
    maxBytes: 64_000,
    criticality: "supporting",
    group: "impacts",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].flux": "pfu",
      "[].energy": "text",
      "[].satellite": "identifier",
    },
    observedAtField: "[].time_tag",
  }),
  "noaa-dst": policy({
    id: "noaa-dst",
    label: "Dst index",
    provider: "NOAA SWPC / Kyoto WDC",
    product: "Kyoto disturbance storm time index",
    endpoint: "/api/solar/dst",
    sourceUrl: "https://services.swpc.noaa.gov/products/kyoto-dst.json",
    softTtlMs: 2 * HOUR,
    hardTtlMs: 6 * HOUR,
    refetchMs: 15 * MINUTE,
    maxRows: 72,
    maxUpstreamBytes: 128_000,
    maxBytes: 32_000,
    criticality: "supporting",
    group: "impacts",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].dst": "nT",
    },
    observedAtField: "[].time_tag",
  }),
  "noaa-drap": policy({
    id: "noaa-drap",
    label: "D-RAP absorption",
    provider: "NOAA SWPC",
    product: "Global D-region absorption prediction grid",
    endpoint: "/api/solar/drap",
    sourceUrl:
      "https://services.swpc.noaa.gov/text/drap_global_frequencies.txt",
    softTtlMs: 15 * MINUTE,
    hardTtlMs: HOUR,
    refetchMs: 15 * MINUTE,
    maxRows: 181,
    maxUpstreamBytes: 750_000,
    maxBytes: 500_000,
    criticality: "optional",
    group: "impacts",
    units: {
      "observation_time": "UTC ISO 8601",
      "forecast_time": "UTC ISO 8601",
      "frequencies[][]": "MHz",
      "latitudes[]": "deg",
      "longitudes[]": "deg",
      "proton_message": "text",
    },
    observedAtField: "observation_time",
  }),
  "noaa-flux-forecast": policy({
    id: "noaa-flux-forecast",
    label: "Solar and geomagnetic forecast",
    provider: "NOAA SWPC",
    product: "Official 3-day solar flux and A-index prediction",
    endpoint: "/api/solar/flux-forecast",
    sourceUrl:
      "https://services.swpc.noaa.gov/text/3-day-solar-geomag-predictions.txt",
    softTtlMs: 8 * HOUR,
    hardTtlMs: 36 * HOUR,
    refetchMs: 4 * HOUR,
    maxRows: 3,
    maxUpstreamBytes: 64_000,
    maxBytes: 24_000,
    criticality: "supporting",
    group: "forecast",
    units: {
      "issued_at": "UTC ISO 8601",
      "forecast[].date": "UTC ISO 8601",
      "forecast[].predicted_flux": "sfu",
      "forecast[].predicted_planetary_a": "ap index (2 nT units)",
    },
    observedAtField: "issued_at",
  }),
  "noaa-flux-outlook": policy({
    id: "noaa-flux-outlook",
    label: "27-day solar and geomagnetic outlook",
    provider: "NOAA SWPC",
    product: "27-day outlook of 10.7 cm flux, planetary A index, and largest Kp",
    endpoint: "/api/solar/flux-outlook",
    sourceUrl: "https://services.swpc.noaa.gov/text/27-day-outlook.txt",
    // Issued weekly (normally Monday); freshness spans the publication cycle
    // while revalidation stays six-hourly to pick up mid-week reissues.
    softTtlMs: 8 * DAY,
    hardTtlMs: 14 * DAY,
    refetchMs: 6 * HOUR,
    maxRows: 27,
    maxUpstreamBytes: 64_000,
    maxBytes: 16_000,
    criticality: "supporting",
    group: "forecast",
    units: {
      "issued_at": "UTC ISO 8601",
      "outlook[].date": "UTC ISO 8601",
      "outlook[].predicted_flux": "sfu",
      "outlook[].predicted_planetary_a": "ap index (2 nT units)",
      "outlook[].predicted_kp": "Kp index (dimensionless)",
    },
    observedAtField: "issued_at",
  }),
  "nasa-cme": policy({
    id: "nasa-cme",
    label: "CME analysis",
    provider: "NASA DONKI",
    product: "Most-accurate CME analysis",
    endpoint: "/api/solar/cme",
    // CCMC moved DONKI's public API here on 2026-09-30; the old kauai host
    // now answers 301. `api/solar/cme.ts` falls back to SIDC CACTus.
    sourceUrl: "https://ccmc.gsfc.nasa.gov/DONKI-API/get/CMEAnalysis",
    softTtlMs: HOUR,
    hardTtlMs: 6 * HOUR,
    refetchMs: HOUR,
    requestDeadlineMs: 10_000,
    maxRows: 24,
    maxUpstreamBytes: 1_000_000,
    maxBytes: 160_000,
    criticality: "optional",
    group: "impacts",
    freshnessBasis: "fetchedAt",
    units: {
      "[].time21_5": "UTC ISO 8601",
      "[].startTime": "UTC ISO 8601",
      "[].latitude": "deg",
      "[].longitude": "deg",
      "[].halfAngle": "deg",
      "[].speed": "km/s",
      "[].type": "text",
      "[].note": "text",
      "[].catalog": "text",
      "[].link": "text",
      "[].activityId": "identifier",
    },
    observedAtField: "[].time21_5",
    // A quiet 14-day window is `[]`: no CME to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "nasa-cme-arrivals": policy({
    id: "nasa-cme-arrivals",
    label: "CME arrivals",
    provider: "NASA DONKI",
    product:
      "CME activities with their most accurate analysis and its latest WSA-Enlil arrival forecast",
    endpoint: "/api/solar/cme-arrivals",
    // DONKI's CME endpoint at CCMC's new host (recorded 2026-10-03). Enlil
    // runs exist only at CCMC: no archive, no fallback.
    sourceUrl: "https://ccmc.gsfc.nasa.gov/DONKI-API/get/CME",
    softTtlMs: HOUR,
    hardTtlMs: 6 * HOUR,
    // The edge keeps an answer 30 min (DESIGN.md §J7).
    refetchMs: 30 * MINUTE,
    requestDeadlineMs: 10_000,
    // The recorded week held 29 activities.
    maxRows: 100,
    // The recorded week was 51 kB; an active week carries more analyses and runs.
    maxUpstreamBytes: 1_000_000,
    // About 560 bytes a row with the source fields (recorded week, #2854),
    // and more with linked flares: 100 rows fit with room.
    maxBytes: 80_000,
    criticality: "optional",
    group: "impacts",
    // A run or a posting can be days old and still the current forecast, so
    // the fetch owns freshness, as for nasa-cme.
    freshnessBasis: "fetchedAt",
    units: {
      "[].activityId": "identifier",
      "[].startTime": "UTC ISO 8601",
      "[].link": "text",
      "[].submissionTime": "UTC ISO 8601",
      "[].time21_5": "UTC ISO 8601",
      "[].latitude": "deg",
      "[].longitude": "deg",
      "[].halfAngle": "deg",
      "[].speed": "km/s",
      "[].modelCompletionTime": "UTC ISO 8601",
      "[].estimatedShockArrivalTime": "UTC ISO 8601",
      "[].isEarthGB": "boolean",
      "[].isEarthMinorImpact": "boolean",
      "[].kp_18": "Kp index (dimensionless)",
      "[].kp_90": "Kp index (dimensionless)",
      "[].kp_135": "Kp index (dimensionless)",
      "[].kp_180": "Kp index (dimensionless)",
      "[].runCmeIds[]": "identifier",
      "[].sourceLocation": "text",
      "[].activeRegionNum": "identifier",
      "[].linkedFlareIds[]": "identifier",
    },
    observedAtField: "[].startTime",
    // A quiet week is `[]`: no CME to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "rice-geomag-forecasts": policy({
    id: "rice-geomag-forecasts",
    label: "Rice geomagnetic forecasts",
    provider: "Rice University Space Weather (academic)",
    product:
      "Neural-network Kp, Dst and AE forecasts (1 h and 3 h, three coupling models) and the Boyle polar-cap potential",
    endpoint: "/api/solar/rice-forecasts",
    // Served from Propulse's own store (rice_geomag_forecasts_latest), which
    // the collector's rice-forecasts job fills from these files every 15 min.
    sourceUrl: "https://mms.rice.edu/spw/forecast/",
    // Rice issues about every 10 minutes: an hour without one is a stall
    // (32 hours in October 2026). The route's staleAfterSeconds is this.
    softTtlMs: HOUR,
    hardTtlMs: 6 * HOUR,
    refetchMs: 5 * MINUTE,
    // The view holds one row per index, cadence and model: 19.
    maxRows: 100,
    // About 130 bytes a stored row: 100 rows fit with room.
    maxUpstreamBytes: 64_000,
    // The 19-row answer serializes to about 3.7 KB; 100 rows to about 15 KB.
    maxBytes: 24_000,
    criticality: "optional",
    group: "details",
    // Each issue is dated by Rice; a stalled feed must read stale.
    freshnessBasis: "observedAt",
    units: {
      issuedAt: "UTC ISO 8601",
      staleAfterSeconds: "s",
      "kp[].cadence": "text",
      "kp[].model": "identifier",
      "kp[].issuedAt": "UTC ISO 8601",
      "kp[].validAt": "UTC ISO 8601",
      "kp[].value": "Kp index (dimensionless)",
      "dst[].cadence": "text",
      "dst[].model": "identifier",
      "dst[].issuedAt": "UTC ISO 8601",
      "dst[].validAt": "UTC ISO 8601",
      "dst[].value": "nT",
      "ae[].cadence": "text",
      "ae[].model": "identifier",
      "ae[].issuedAt": "UTC ISO 8601",
      "ae[].validAt": "UTC ISO 8601",
      "ae[].value": "nT",
      "boyle[].cadence": "text",
      "boyle[].model": "identifier",
      "boyle[].issuedAt": "UTC ISO 8601",
      "boyle[].validAt": "UTC ISO 8601",
      "boyle[].value": "kV",
    },
    observedAtField: "issuedAt",
  }),
  "noaa-ovation-edge": policy({
    id: "noaa-ovation-edge",
    label: "Aurora oval edge",
    provider: "NOAA SWPC",
    product:
      "Equatorward edge of the OVATION aurora oval at 10 % probability, in geomagnetic latitude, per hemisphere",
    endpoint: "/api/solar/aurora-edge",
    // The grid `/api/aurora` passes through for the globe (recorded
    // 2026-10-03); this route keeps only its edge and its times.
    sourceUrl:
      "https://services.swpc.noaa.gov/json/ovation_aurora_latest.json",
    // Observation Time trails publication by 7-10 min and the edge cache
    // adds up to 5 min, so a healthy answer can be ~20 min old; 25 min
    // keeps it from reading stale between NOAA updates.
    softTtlMs: 25 * MINUTE,
    hardTtlMs: HOUR,
    // The edge keeps an answer 5 min (DESIGN.md §J7).
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 10_000,
    // The adapter reads exactly OVATION's 1 degree grid: 360 longitudes by
    // 181 latitudes.
    maxRows: 65_160,
    // The recorded grid was 921 kB; a storm's three-digit cells add a little.
    maxUpstreamBytes: 2_000_000,
    // About 250 bytes.
    maxBytes: 4_000,
    criticality: "optional",
    group: "impacts",
    // A nowcast from the solar wind measured at OVATION's Observation Time:
    // the measurement owns freshness.
    freshnessBasis: "observedAt",
    units: {
      observedAt: "UTC ISO 8601",
      forecastAt: "UTC ISO 8601",
      edgeNorth: "deg",
      edgeSouth: "deg",
    },
    observedAtField: "observedAt",
  }),
  "swpc-scales": policy({
    id: "swpc-scales",
    label: "NOAA weather scales",
    provider: "NOAA SWPC",
    product: "Current R, S, and G scale levels",
    endpoint: "/api/solar/scales",
    sourceUrl: "https://services.swpc.noaa.gov/products/noaa-scales.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 2 * MINUTE,
    maxRows: 5,
    maxUpstreamBytes: 64_000,
    maxBytes: 16_000,
    criticality: "critical",
    group: "now",
    units: {
      "observed_at": "UTC ISO 8601",
      "radio_blackout.scale": "NOAA scale level (0-5)",
      "radio_blackout.text": "text",
      "solar_radiation.scale": "NOAA scale level (0-5)",
      "solar_radiation.text": "text",
      "geomagnetic_storm.scale": "NOAA scale level (0-5)",
      "geomagnetic_storm.text": "text",
    },
    observedAtField: "observed_at",
  }),
  "swpc-alerts": policy({
    id: "swpc-alerts",
    label: "Official alerts",
    provider: "NOAA SWPC",
    product: "Alerts, watches, warnings, and summaries",
    endpoint: "/api/solar/alerts",
    sourceUrl: "https://services.swpc.noaa.gov/products/alerts.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: MINUTE,
    maxRows: 40,
    maxUpstreamBytes: 500_000,
    maxBytes: 160_000,
    criticality: "critical",
    group: "now",
    freshnessBasis: "fetchedAt",
    units: {
      "[].product_id": "identifier",
      "[].issued_at": "UTC ISO 8601",
      "[].title": "text",
      "[].message": "text",
      "[].severity": "text",
    },
    observedAtField: "[].issued_at",
    // No bulletin in the product is `[]`: nothing issued to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "swpc-xray-latest": policy({
    id: "swpc-xray-latest",
    label: "Latest X-ray flare",
    provider: "NOAA SWPC",
    product: "Latest GOES X-ray flare classification",
    endpoint: "/api/solar/xray-latest",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/xray-flares-latest.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 2 * MINUTE,
    maxRows: 1,
    maxUpstreamBytes: 128_000,
    maxBytes: 12_000,
    criticality: "supporting",
    group: "impacts",
    freshnessBasis: "fetchedAt",
    units: {
      "time_tag": "UTC ISO 8601",
      "current_class": "GOES flare class",
      "max_class": "GOES flare class",
      "begin_time": "UTC ISO 8601",
      "max_time": "UTC ISO 8601",
      "end_time": "UTC ISO 8601",
      "satellite": "identifier",
    },
    observedAtField: "time_tag",
  }),
  "swpc-xray-flares-7d": policy({
    id: "swpc-xray-flares-7d",
    label: "X-ray flares (7 day)",
    provider: "NOAA SWPC",
    product: "7-day GOES X-ray flare list",
    endpoint: "/api/solar/xray-flares",
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/xray-flares-7-day.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    refetchMs: 5 * MINUTE,
    maxRows: 60,
    maxUpstreamBytes: 512_000,
    maxBytes: 24_000,
    criticality: "supporting",
    group: "details",
    // A quiet week can leave the newest flare hours old; that is current
    // data, not a stale feed.
    freshnessBasis: "fetchedAt",
    units: {
      "[].beginTime": "UTC ISO 8601",
      "[].maxTime": "UTC ISO 8601",
      "[].endTime": "UTC ISO 8601",
      "[].maxClass": "GOES flare class",
      "[].region": "identifier",
    },
    observedAtField: "[].maxTime",
    // A flare-free week is `[]`: no flare maximum to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "swpc-flare-locations": policy({
    id: "swpc-flare-locations",
    label: "Flare locations",
    provider: "NOAA SWPC",
    product:
      "GOES X-ray flares of the last 48 hours with the SUVI Stonyhurst position of each flare site and the region SWPC credits it to",
    endpoint: "/api/solar/flare-locations",
    // SUVI's flare positions (recorded 2026-10-03), joined to class and
    // timing from swpc-xray-flares-7d's XRS list, which the route also reads,
    // and to the region of SWPC's edited X-ray event (optional, #2854).
    sourceUrl:
      "https://services.swpc.noaa.gov/json/goes/primary/suvi-flares-7-day.json",
    softTtlMs: 5 * MINUTE,
    hardTtlMs: 30 * MINUTE,
    // The edge keeps an answer 1 min (DESIGN.md §J7); NOAA rewrites both
    // lists every minute.
    refetchMs: MINUTE,
    // The newest 100 are kept: the recorded week averaged 5 flares a day,
    // and even one every 30 min for 48 h is 96.
    maxRows: 100,
    // Per list. The recorded week was 13.4 kB (XRS) and 4.8 kB (SUVI), about
    // 380 and 430 bytes a row; an active week of a few hundred flares, and
    // a SUVI row every 4 min through each one it tracks, stays under 1 MB.
    maxUpstreamBytes: 1_000_000,
    // About 260 bytes a located row with its region (#2854).
    maxBytes: 40_000,
    criticality: "optional",
    group: "impacts",
    // The newest flare can be days old and still the newest, as for the XRS
    // list: the fetch owns freshness.
    freshnessBasis: "fetchedAt",
    units: {
      "[].startTime": "UTC ISO 8601",
      "[].peakTime": "UTC ISO 8601",
      "[].endTime": "UTC ISO 8601",
      "[].flareClass": "GOES flare class",
      "[].peakFlux": "W/m^2",
      "[].latitude": "deg",
      "[].longitude": "deg",
      "[].locatedAt": "UTC ISO 8601",
      "[].region": "identifier",
    },
    observedAtField: "[].peakTime",
    // A flare-free 48 h is `[]`: no flare peak to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "swpc-solar-regions": policy({
    id: "swpc-solar-regions",
    label: "Active regions",
    provider: "NOAA SWPC",
    product:
      "Numbered active regions of the newest daily region summary: position, area, spot and magnetic class, flare counts and flare probabilities",
    endpoint: "/api/solar/active-regions",
    // 30 report days, newest first (recorded 2026-10-03). SWPC adds to the
    // current day's rows as it numbers regions (two at 16:07 UTC that day).
    sourceUrl: "https://services.swpc.noaa.gov/json/solar_regions.json",
    // A report day is dated by its 00:00 UTC, so its rows read a day old by
    // its end; 36 h lets the next day's rows arrive without reading stale.
    softTtlMs: 36 * HOUR,
    hardTtlMs: 3 * DAY,
    refetchMs: HOUR,
    // The recorded month peaked at 11 regions a day; the newest two days
    // merged hold one row per region, so 60 is ample.
    maxRows: 60,
    // The recorded 30 days were 134.8 kB, about 580 bytes a row; an active
    // month of 30 regions a day stays under 1 MB.
    maxUpstreamBytes: 1_000_000,
    // About 480 bytes a row.
    maxBytes: 32_000,
    criticality: "optional",
    group: "details",
    // The region summary is an observation of the day it names: the report
    // day owns freshness.
    freshnessBasis: "observedAt",
    units: {
      "[].region": "identifier",
      "[].reportDate": "UTC ISO 8601",
      "[].positionAt": "UTC ISO 8601",
      "[].latitude": "deg",
      "[].longitude": "deg",
      "[].carringtonLongitude": "deg",
      "[].area": "MSH",
      "[].spotClass": "text",
      "[].numberSpots": "count",
      "[].magClass": "text",
      "[].departed": "boolean",
      "[].cXrayEvents": "count",
      "[].mXrayEvents": "count",
      "[].xXrayEvents": "count",
      "[].cFlareProbability": "%",
      "[].mFlareProbability": "%",
      "[].xFlareProbability": "%",
      "[].protonProbability": "%",
      "[].firstDate": "UTC ISO 8601",
    },
    observedAtField: "[].reportDate",
    // A summary listing no region at all is `[]`: no report day to date it by.
    observedAtWhenEmpty: "fetchedAt",
  }),
  "swpc-aurora-power": policy({
    id: "swpc-aurora-power",
    label: "Aurora hemispheric power",
    provider: "NOAA SWPC",
    product:
      "OVATION nowcast hemispheric power, north and south, from the newest tabular row",
    endpoint: "/api/solar/aurora-power",
    // The current UTC day, a row every 5 min (recorded 2026-10-03).
    sourceUrl:
      "https://services.swpc.noaa.gov/text/aurora-nowcast-hemi-power.txt",
    // The same OVATION run noaa-ovation-edge reads, so the same limits.
    softTtlMs: 25 * MINUTE,
    hardTtlMs: HOUR,
    // The edge keeps an answer 5 min, as for aurora-edge.
    refetchMs: 5 * MINUTE,
    // The adapter keeps the newest row only.
    maxRows: 1,
    // The recorded day to 22:45 UTC was 15.3 kB; a full day is about 16 kB.
    maxUpstreamBytes: 64_000,
    // About 150 bytes.
    maxBytes: 4_000,
    criticality: "optional",
    group: "impacts",
    // A nowcast from the solar wind measured at the row's Observation time:
    // the measurement owns freshness.
    freshnessBasis: "observedAt",
    units: {
      observedAt: "UTC ISO 8601",
      forecastAt: "UTC ISO 8601",
      north: "GW",
      south: "GW",
    },
    observedAtField: "observedAt",
  }),
  "swpc-solar-wind-mag": policy({
    id: "swpc-solar-wind-mag",
    label: "Solar-wind magnetic field",
    provider: "NOAA SWPC",
    product: "Latest solar-wind magnetic-field summary",
    endpoint: "/api/solar/wind-mag",
    sourceUrl:
      "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
    softTtlMs: 15 * MINUTE,
    hardTtlMs: HOUR,
    refetchMs: 2 * MINUTE,
    maxRows: 1,
    maxUpstreamBytes: 8_000,
    maxBytes: 8_000,
    criticality: "supporting",
    group: "details",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].bx_gsm": "nT",
      "[].by_gsm": "nT",
      "[].bz_gsm": "nT",
      "[].bt": "nT",
    },
    observedAtField: "[].time_tag",
  }),
  "swpc-solar-wind-plasma": policy({
    id: "swpc-solar-wind-plasma",
    label: "Solar-wind plasma",
    provider: "NOAA SWPC",
    product: "RTSW one-minute solar-wind speed and density, retained for 24 hours",
    endpoint: "/api/solar/wind-plasma",
    sourceUrl: "https://services.swpc.noaa.gov/json/rtsw/rtsw_wind_1m.json",
    softTtlMs: 15 * MINUTE,
    hardTtlMs: HOUR,
    refetchMs: 2 * MINUTE,
    requestDeadlineMs: 12_000,
    maxRows: 2_500,
    maxUpstreamBytes: 4_000_000,
    maxBytes: 320_000,
    criticality: "supporting",
    group: "details",
    units: {
      "[].time_tag": "UTC ISO 8601",
      "[].density": "cm^-3",
      "[].speed": "km/s",
      "[].temperature": "K",
    },
    observedAtField: "[].time_tag",
  }),
  "swpc-glotec": policy({
    id: "swpc-glotec",
    label: "Global total electron content",
    provider: "NOAA SWPC",
    product: "GloTEC global vertical total electron content, 10-minute nowcast",
    endpoint: "/api/solar/tec",
    // The index lists every grid file of the last 30 days, newest last.
    sourceUrl:
      "https://services.swpc.noaa.gov/products/glotec/geojson_2d_urt.json",
    // GloTEC runs every 10 minutes, but each grid lands 22-26 minutes after
    // its time_tag and reaches the index a few minutes later, so the newest
    // listed grid is normally 30-40 minutes old (recorded 2026-10-02).
    softTtlMs: 75 * MINUTE,
    hardTtlMs: 2 * HOUR,
    refetchMs: 10 * MINUTE,
    requestDeadlineMs: 15_000,
    // One point per 2.5 deg x 5 deg cell: 72 latitudes x 72 longitudes.
    maxRows: 5_184,
    // The index is ~0.5 MB and one GeoJSON grid ~2.5 MB.
    maxUpstreamBytes: 5_000_000,
    // The compact { lat, lon, tec } grid serializes to ~0.26 MB.
    maxBytes: 400_000,
    criticality: "optional",
    group: "impacts",
    units: {
      timestamp: "UTC ISO 8601",
      "grid[].lat": "deg",
      "grid[].lon": "deg",
      "grid[].tec": "TECU",
    },
    observedAtField: "timestamp",
  }),
  "sdo-sun3d-frame": policy({
    id: "sdo-sun3d-frame",
    label: "3D Sun frame",
    provider: "NASA SDO via Propulse archive",
    product:
      "Newest archived SDO disk frame of a product, with its disk geometry, B0 and L0",
    endpoint: "/api/solar/sun3d-frame",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    // GSFC's AIA stale age (mediaProducts.ts). One policy serves every
    // product, so a JSOC HMI frame (stale after 90 minutes) reads stale
    // 30 minutes early; the archive window below is each product's own.
    softTtlMs: HOUR,
    // Every archived disk product is served for 24 h (hardTtlSeconds).
    hardTtlMs: DAY,
    // The collector archives a frame every 10 minutes.
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 5_000,
    maxRows: 1,
    // One PostgREST row, ~250 bytes.
    maxUpstreamBytes: 8_192,
    // The envelope serializes to ~0.6 KB.
    maxBytes: 4_000,
    criticality: "optional",
    group: "details",
    // The frame's age is the image's age (DESIGN.md §J7).
    freshnessBasis: "observedAt",
    units: SUN3D_FRAME_UNITS,
    observedAtField: "observedAt",
  }),
  "goes-suvi-sun3d-frame": policy({
    id: "goes-suvi-sun3d-frame",
    label: "3D Sun standby frame",
    provider: "NOAA SWPC",
    product: "Newest GOES SUVI 195 Å composite, with its disk geometry, B0 and L0",
    endpoint: "/api/solar/sun3d-suvi-frame",
    // The SUVI product page AIA 193's SUVI backup cites (mediaProducts.ts);
    // the manifest URL stays in that backup upstream, which the route reads.
    sourceUrl:
      "https://www.swpc.noaa.gov/products/goes-solar-ultraviolet-imager-suvi",
    // The SUVI backup's stale age (staleAfterSeconds): composites start every
    // 4 min and land 5 to 10 min later.
    softTtlMs: 40 * MINUTE,
    // AIA 193's hard TTL: the image route serves a named SUVI frame only
    // within it (DESIGN.md §C4 "SUVI 195 · standby").
    hardTtlMs: DAY,
    refetchMs: 5 * MINUTE,
    requestDeadlineMs: 5_000,
    maxRows: 1,
    // The manifest reader's own budget (api/_lib/handlers/solarImageArchive.ts):
    // SWPC's 24 h manifest was 41 kB on 1 Oct 2026.
    maxUpstreamBytes: 128_000,
    // The envelope serializes to ~0.6 KB, as sdo-sun3d-frame's does.
    maxBytes: 4_000,
    criticality: "optional",
    group: "details",
    // The frame's age is the image's age (DESIGN.md §J7).
    freshnessBasis: "observedAt",
    units: SUN3D_FRAME_UNITS,
    observedAtField: "observedAt",
  }),
};

export const SOLAR_SOURCE_IDS = Object.keys(
  SOLAR_SOURCE_POLICIES,
) as SolarSourceId[];

export const SOLAR_QUERY_KEYS: Record<
  SolarSourceId,
  readonly ["solar", "v1", string]
> = {
  "noaa-k-index": ["solar", "v1", "k-index"],
  "gfz-kp": ["solar", "v1", "kp-gfz"],
  "noaa-solar-flux": ["solar", "v1", "flux"],
  "noaa-magnetometer": ["solar", "v1", "magnetometer"],
  "noaa-magnetometer-24h": ["solar", "v1", "magnetometer-24h"],
  "noaa-probabilities": ["solar", "v1", "probabilities"],
  "noaa-sunspots": ["solar", "v1", "sunspots"],
  "noaa-solar-cycle": ["solar", "v1", "solar-cycle"],
  "noaa-xray": ["solar", "v1", "xray"],
  "noaa-xray-24h": ["solar", "v1", "xray-24h"],
  "noaa-protons": ["solar", "v1", "protons"],
  "noaa-dst": ["solar", "v1", "dst"],
  "noaa-drap": ["solar", "v1", "drap"],
  "noaa-flux-forecast": ["solar", "v1", "flux-forecast"],
  "noaa-flux-outlook": ["solar", "v1", "flux-outlook"],
  "nasa-cme": ["solar", "v1", "cme"],
  "nasa-cme-arrivals": ["solar", "v1", "cme-arrivals"],
  "rice-geomag-forecasts": ["solar", "v1", "rice-forecasts"],
  "noaa-ovation-edge": ["solar", "v1", "aurora-edge"],
  "swpc-scales": ["solar", "v1", "scales"],
  "swpc-alerts": ["solar", "v1", "alerts"],
  "swpc-xray-latest": ["solar", "v1", "xray-latest"],
  "swpc-xray-flares-7d": ["solar", "v1", "xray-flares-7d"],
  "swpc-flare-locations": ["solar", "v1", "flare-locations"],
  "swpc-solar-regions": ["solar", "v1", "active-regions"],
  "swpc-aurora-power": ["solar", "v1", "aurora-power"],
  "swpc-solar-wind-mag": ["solar", "v1", "wind-mag"],
  "swpc-solar-wind-plasma": ["solar", "v1", "wind-plasma"],
  "swpc-glotec": ["solar", "v1", "tec"],
  "sdo-sun3d-frame": ["solar", "v1", "sun3d-frame"],
  "goes-suvi-sun3d-frame": ["solar", "v1", "sun3d-suvi-frame"],
};

export function getSolarSourcePolicy(id: SolarSourceId): SolarSourcePolicy {
  return SOLAR_SOURCE_POLICIES[id];
}

/** Keep edge revalidation cadence independent from observation usability. */
export function getSolarEdgeCacheTtlMs(policy: SolarSourcePolicy): number {
  return Math.min(policy.refetchMs, policy.softTtlMs);
}
