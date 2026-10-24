import {
  twoline2satrec,
  propagate,
  gstime,
  eciToEcf,
  ecfToLookAngles,
  eciToGeodetic,
  degreesLat,
  degreesLong,
} from "satellite.js";
import { getCorrectedFrequencies } from "./doppler";

export const PASS_STEP_SECONDS = 10;
export const TLE_VALIDITY_SECONDS = 7 * 86400;
export interface PassInput {
  norad: number;
  lat: number;
  lon: number;
  start: number;
  days: number;
  uplinkHz: number;
  downlinkHz: number;
}
export interface StoredElements {
  norad_id: number;
  satellite_name: string;
  tle_line1: string;
  tle_line2: string;
  collected_at: string;
}
/** Orbital epoch, independent of when the collector retrieved the elements. */
export function tleEpoch(line: string): number {
  const text = line.slice(18, 32);
  if (!/^\d{5}\.\d{8}$/.test(text)) throw new Error("Invalid orbital epoch");
  const year = Number(text.slice(0, 2)),
    day = Number(text.slice(2));
  const fullYear = year < 57 ? year + 2000 : year + 1900;
  const length =
    (Date.UTC(fullYear + 1, 0, 1) - Date.UTC(fullYear, 0, 1)) / 86400000;
  if (day < 1 || day >= length + 1) throw new Error("Invalid orbital day");
  return Date.UTC(fullYear, 0, 1) + (day - 1) * 86400000;
}

/** WGS84 look angles. Doppler retains the browser's unchanged spherical
 * one-second range-difference approximation rather than claiming CAT accuracy. */
export function predictServerPasses(row: StoredElements, input: PassInput) {
  const rec = twoline2satrec(row.tle_line1, row.tle_line2);
  const observer = {
    longitude: (input.lon * Math.PI) / 180,
    latitude: (input.lat * Math.PI) / 180,
    height: 0,
  };
  const end = input.start + input.days * 86400000;
  function sample(time: number) {
    const date = new Date(time),
      pv = propagate(rec, date);
    if (!pv || rec.error !== 0 || !pv.position || !pv.velocity)
      throw new Error("Orbit propagation unavailable");
    const gmst = gstime(date),
      look = ecfToLookAngles(observer, eciToEcf(pv.position, gmst));
    if (![look.elevation, look.azimuth, look.rangeSat].every(Number.isFinite))
      throw new Error("Invalid orbit geometry");
    return {
      time,
      elevation: (look.elevation * 180) / Math.PI,
      azimuth: (look.azimuth * 180) / Math.PI,
      pv,
      gmst,
    };
  }
  function crossing(low: number, high: number, rising: boolean) {
    while (high - low > 250) {
      const mid = (low + high) / 2;
      if (sample(mid).elevation > 0 === rising) high = mid;
      else low = mid;
    }
    return (low + high) / 2;
  }
  function geographic(time: number) {
    const s = sample(time),
      p = eciToGeodetic(s.pv.position, s.gmst),
      v = s.pv.velocity;
    return {
      lat: degreesLat(p.latitude),
      lon: degreesLong(p.longitude),
      alt: p.height,
      velocity: Math.hypot(v.x, v.y, v.z),
    };
  }
  const transponder = {
    name: "Requested carriers",
    mode: "FM" as const,
    inverted: false,
    uplinkRangeHz: [input.uplinkHz, input.uplinkHz] as [number, number],
    downlinkRangeHz: [input.downlinkHz, input.downlinkHz] as [number, number],
  };
  function finish(
    aos: number,
    los: number,
    best: ReturnType<typeof sample>,
    before: boolean,
    after: boolean,
  ) {
    // Refine around the highest sampled point, not an assumed single global
    // maximum: continuously visible high-orbit arcs can have several peaks.
    let low = Math.max(aos, best.time - PASS_STEP_SECONDS * 1000);
    let high = Math.min(los, best.time + PASS_STEP_SECONDS * 1000);
    while (high - low > 250) {
      const a = low + (high - low) / 3,
        b = high - (high - low) / 3;
      if (sample(a).elevation < sample(b).elevation) low = a;
      else high = b;
    }
    const refined = sample((low + high) / 2),
      peak = refined.elevation > best.elevation ? refined : best;
    // A continuously visible high-orbit arc must not produce a multi-megabyte
    // minute-by-minute response. Ordinary LEO passes retain 60-second samples.
    const dopplerStepSeconds = Math.max(
      60,
      Math.ceil((los - aos) / (509 * 1000)),
    );
    const times = [aos, peak.time, los];
    for (
      let t = aos + dopplerStepSeconds * 1000;
      t < los;
      t += dopplerStepSeconds * 1000
    )
      times.push(t);
    const doppler = [...new Set(times)]
      .sort((a, b) => a - b)
      .map((time) => {
        const corrected = getCorrectedFrequencies(
          geographic(time),
          geographic(time - 1000),
          { lat: input.lat, lon: input.lon, alt: 0 },
          transponder,
          1,
        );
        if (!Object.values(corrected).every(Number.isFinite))
          throw new Error("Invalid Doppler");
        return {
          time: new Date(time).toISOString(),
          rangeRateKmS: corrected.rangeRateKmS,
          uplinkShiftHz: corrected.uplinkShiftHz,
          downlinkShiftHz: corrected.downlinkShiftHz,
          correctedUplinkHz: corrected.uplinkHz,
          correctedDownlinkHz: corrected.downlinkHz,
        };
      });
    return {
      aos: new Date(aos).toISOString(),
      ...(after
        ? { forecastEnd: new Date(los).toISOString() }
        : { los: new Date(los).toISOString(), losAz: sample(los).azimuth }),
      peak: new Date(peak.time).toISOString(),
      maxEl: peak.elevation,
      aosAz: sample(aos).azimuth,
      aosBeforeWindow: before,
      losAfterWindow: after,
      maxElLowerBound: before || after,
      dopplerStepSeconds,
      doppler,
    };
  }
  const passes: ReturnType<typeof finish>[] = [];
  let previous = sample(input.start),
    best = previous;
  let aos: number | null = previous.elevation > 0 ? input.start : null;
  let before = aos !== null;
  for (
    let time = Math.min(input.start + PASS_STEP_SECONDS * 1000, end);
    ;
    time = Math.min(time + PASS_STEP_SECONDS * 1000, end)
  ) {
    const current = sample(time);
    if (aos === null && previous.elevation <= 0 && current.elevation > 0) {
      aos = crossing(previous.time, time, true);
      best = current;
      before = false;
    }
    if (aos !== null) {
      if (current.elevation > best.elevation) best = current;
      if (current.elevation <= 0) {
        passes.push(
          finish(
            aos,
            crossing(previous.time, time, false),
            best,
            before,
            false,
          ),
        );
        aos = null;
      }
    }
    previous = current;
    if (time === end) break;
  }
  if (aos !== null) passes.push(finish(aos, end, best, before, true));
  return passes;
}
