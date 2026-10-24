import { adaptMagnetometer } from "../../src/lib/solar/adapters";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";
import type { SolarSourcePolicy } from "../../src/lib/solar/sourcePolicies";

export const config = { runtime: "edge" };

/**
 * NOAA SWPC's propagated solar wind: the last hour of one-minute L1 rows,
 * dated by observation (`time_tag`). Its `by`, `bz` and `bt` are the RTSW
 * active spacecraft's GSM field, the same values as the primary's `by_gsm`,
 * `bz_gsm` and `bt` (recorded 2 Oct 2026, #2378). The previous fallback,
 * `products/solar-wind/mag-1-day.json`, answers 404.
 */
const FALLBACK_URL =
  "https://services.swpc.noaa.gov/products/geospace/propagated-solar-wind-1-hour.json";
const FALLBACK_COLUMNS = ["time_tag", "by", "bz", "bt"] as const;

/**
 * The propagated solar wind matrix as magnetometer records. Throws unless
 * its header row names every column read, so a renamed product fails rather
 * than passing a different field off as GSM Bz.
 */
function propagatedMagnetometerRecords(raw: unknown): Record<string, unknown>[] {
  const header = Array.isArray(raw) && Array.isArray(raw[0]) ? (raw[0] as unknown[]) : [];
  const [time, by, bz, bt] = FALLBACK_COLUMNS.map((name) => header.indexOf(name));
  if ([time, by, bz, bt].includes(-1)) {
    throw new Error("Propagated solar wind header is missing a magnetic field column");
  }
  return (raw as unknown[]).slice(1).flatMap((row) =>
    Array.isArray(row)
      ? [{ time_tag: row[time], by_gsm: row[by], bz_gsm: row[bz], bt: row[bt] }]
      : [],
  );
}

async function loadMagnetometer(signal: AbortSignal, policy: SolarSourcePolicy) {
  try {
    return await fetchSolarUpstream(policy.sourceUrl, {
      signal,
      accept: "json",
      maxBytes: policy.maxUpstreamBytes,
    });
  } catch (primaryError) {
    try {
      const fallback = await fetchSolarUpstream(FALLBACK_URL, {
        signal,
        accept: "json",
        maxBytes: policy.maxUpstreamBytes,
      });
      return propagatedMagnetometerRecords(fallback);
    } catch {
      throw primaryError;
    }
  }
}

export default createSolarHandler({
  sourceId: "noaa-magnetometer",
  load: loadMagnetometer,
  adapt: (raw, policy) => adaptMagnetometer(raw, policy.maxRows),
});
