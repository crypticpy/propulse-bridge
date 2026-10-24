import { COAST_DISTANCE_BASE64 } from "./coastDistance.generated";

// Decode once per isolate; DataView makes little-endian explicit on all hosts.
const encoded = atob(COAST_DISTANCE_BASE64);
const bytes = Uint8Array.from(encoded, (ch) => ch.charCodeAt(0));
const grid = new DataView(bytes.buffer);

/** 1 degree bilinear climatology lookup; longitude is periodic. */
export function distanceToCoast(lat: number, lon: number): number {
  const y = Math.max(0, Math.min(140, lat + 70));
  const x = (((lon + 180) % 360) + 360) % 360;
  const x0 = Math.floor(x),
    y0 = Math.min(139, Math.floor(y));
  const tx = x - x0,
    ty = y - y0;
  const at = (row: number, col: number) =>
    grid.getInt16((row * 360 + (col % 360)) * 2, true);
  const lower = at(y0, x0) * (1 - tx) + at(y0, x0 + 1) * tx;
  const upper = at(y0 + 1, x0) * (1 - tx) + at(y0 + 1, x0 + 1) * tx;
  return lower * (1 - ty) + upper * ty;
}

function smoothstep(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

/** Declared climatology smoothing scales, NOT calibrated physical constants.
 * 150 km inland accommodates variable marine-air advection; 400 km offshore
 * softens the coastal enhancement while retaining a 0.6 open-ocean plateau.
 * ITU P.452-18's 50 km coastal zone is not an e-folding law:
 * https://www.itu.int/dms_pubrec/itu-r/rec/p/R-REC-P.452-18-202310-I!!PDF-E.pdf
 * Sea-breeze penetration varies with synoptic winds and terrain:
 * https://doi.org/10.1175/1520-0450(1997)036<1577:AOANSO>2.0.CO;2
 * CASPER-East describes near-shore variability, not a universal 400 km law:
 * https://doi.org/10.1029/2022JD037423
 */
export function coastalFactorAtDistance(d: number): number {
  return d >= 0
    ? 0.6 + 0.3 * Math.exp(-d / 400)
    : Math.max(0.1, 0.9 * Math.exp(d / 150));
}

export function getCoastalFactor(lat: number, lon: number): number {
  const d = distanceToCoast(lat, lon);
  const gulfLon = ((((lon - 52 + 180) % 360) + 360) % 360) - 180;
  // Only the Persian Gulf retains a named boost. Gaussian widths and amplitude
  // are heuristics; observations support the hot spot, not these parameters.
  // https://doi.org/10.1175/1520-0450(1999)038<1293:OOSSRD>2.0.CO;2
  const gulf =
    0.05 *
    Math.exp(-0.5 * (((lat - 26) / 3) ** 2 + (gulfLon / 4) ** 2)) *
    Math.exp(-Math.abs(d) / (d < 0 ? 150 : 400));
  const factor = Math.min(1, coastalFactorAtDistance(d) + gulf);
  const polar = smoothstep((Math.abs(lat) - 60) / 10);
  return factor * (1 - polar) + 0.1 * polar;
}

/** Continuous at shore, exactly zero inland. 50 km is a grid-scale transition
 * (~half a 1 degree cell), not a physical onset distance for evaporation ducts.
 */
export function evaporationSeaWeight(d: number): number {
  return smoothstep(d / 50);
}

/** Continuous replacement for the old 35 degree zero-to-0.3 latitude jump. */
export function evaporationLatitudeFactor(lat: number): number {
  const a = Math.abs(lat);
  if (a <= 20) return 0.8;
  if (a <= 35) return 0.8 - (0.5 * (a - 20)) / 15;
  return Math.max(0, 0.3 * (1 - (a - 35) / 25));
}
