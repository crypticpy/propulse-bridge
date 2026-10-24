/**
 * #2610 (sun-3d P0d, docs/designs/sun-3d/DESIGN.md §B2, §C2): where the Sun's
 * disk sits in an SDO frame and which way its axis points, so a frame can be
 * projected onto the sphere.
 *
 * - Disk radius in pixels: r☉ = 959.63″ / d_AU over the frame's plate scale.
 *   GSFC's AIA browse frames and JSOC's HMI quick-look frames are rendered
 *   from the 4096 px detector image at a fixed scale (AIA 0.6″, HMI 0.504″
 *   per detector pixel) and centred, so a frame N px wide has 0.6″ × 4096 / N
 *   (AIA) or 0.504″ × 4096 / N (HMI) per pixel and the disk centre is the
 *   frame centre. A limb fit on recorded 1024 and 2048 frames checks both
 *   (geometry.test.ts); it cannot check rotation, and the frames are taken
 *   as published, solar north up. The radius is the photosphere's; AIA 193's
 *   EUV limb sits about 3650 km higher.
 * - d_AU, the Sun's apparent longitude: the shared solar-position API
 *   (src/lib/propagation/geometry/solarPosition.ts: Meeus, Astronomical
 *   Algorithms (2nd ed.) ch. 25, low accuracy, 0.01°), evaluated at TT as
 *   Meeus prescribes. SDO's geosynchronous orbit moves it at most 42 000 km
 *   (0.03 %) from the Earth's centre; that is ignored.
 * - B0 (heliographic latitude of the disk centre) and L0 (its Carrington
 *   longitude): Meeus ch. 29.
 *
 * Pure functions on UTC epoch milliseconds. Imported by api/ (a Node
 * function), so every relative import carries `.js`.
 */
import { solarPosition } from "../propagation/geometry/solarPosition.js";

/** The photospheric radius, IAU 2015 nominal (RSUN_REF in SDO headers). */
export const SOLAR_RADIUS_KM = 696_000;
/** The Sun's angular radius at 1 AU: 696 000 km over 1 AU. */
export const SOLAR_RADIUS_ARCSEC_AT_1AU = 959.63;

export type Sun3dImageKind = "sdo-aia" | "sdo-hmi";

/** Arcseconds per pixel of the 4096 px detector image. */
const DETECTOR_PLATE_SCALE_ARCSEC: Record<Sun3dImageKind, number> = {
  "sdo-aia": 0.6,
  "sdo-hmi": 0.504,
};
const DETECTOR_SIZE_PX = 4096;

/** TT − UTC since 2017: 32.184 s + 37 leap seconds. */
const TT_MINUS_UTC_SECONDS = 69.184;
const DEG = Math.PI / 180;

function julianEphemerisDay(utcMs: number): number {
  return (utcMs + TT_MINUS_UTC_SECONDS * 1_000) / 86_400_000 + 2_440_587.5;
}

function normalizeDeg(value: number): number {
  return ((value % 360) + 360) % 360;
}

/**
 * The shared position at TT. Meeus ch. 25 takes T from the Julian Ephemeris
 * Day; the shared API takes T from its instant as given, so it is handed the
 * TT instant (69 s of UT would move λ by 0.0008°).
 */
function sunPositionAtTt(utcMs: number) {
  return solarPosition(new Date(utcMs + TT_MINUS_UTC_SECONDS * 1_000));
}

/** The Sun–Earth distance in AU at `utcMs`. */
export function sunDistanceAu(utcMs: number): number {
  return sunPositionAtTt(utcMs).distanceAu;
}

/** The Sun's apparent geocentric longitude in degrees at `utcMs`. */
export function sunApparentLongitudeDeg(utcMs: number): number {
  return sunPositionAtTt(utcMs).apparentLongitudeDeg;
}

export interface SolarOrientation {
  /** Heliographic latitude of the disk centre, degrees (−7.25 to +7.25). */
  b0Deg: number;
  /** Carrington longitude of the disk centre, degrees in [0, 360). */
  l0Deg: number;
}

/** Meeus ch. 29: B0 and L0 at `utcMs`. */
export function solarOrientation(utcMs: number): SolarOrientation {
  const jde = julianEphemerisDay(utcMs);
  const theta = ((jde - 2_398_220) * 360) / 25.38;
  const inclination = 7.25 * DEG;
  const node = 73.6667 + (1.3958333 * (jde - 2_396_758)) / 36_525;
  const lambdaMinusNode = (sunApparentLongitudeDeg(utcMs) - node) * DEG;
  const b0 = Math.asin(Math.sin(lambdaMinusNode) * Math.sin(inclination));
  const eta = Math.atan2(
    -Math.sin(lambdaMinusNode) * Math.cos(inclination),
    -Math.cos(lambdaMinusNode),
  );
  return {
    b0Deg: b0 / DEG,
    l0Deg: normalizeDeg(eta / DEG - theta),
  };
}

export interface Sun3dDiskGeometry {
  /** The frame's width and height in pixels. */
  sizePx: number;
  /** Disk centre in pixels from the frame's left edge (pixel i spans [i, i + 1)). */
  centreXPx: number;
  /** Disk centre in pixels from the frame's top edge. */
  centreYPx: number;
  /** Photospheric disk radius in pixels. */
  radiusPx: number;
}

/** Where the photospheric disk sits in an `sizePx` square frame of `kind` observed at `observedMs`. */
export function sun3dDiskGeometry(
  kind: Sun3dImageKind,
  sizePx: number,
  observedMs: number,
): Sun3dDiskGeometry {
  const plateScale =
    (DETECTOR_PLATE_SCALE_ARCSEC[kind] * DETECTOR_SIZE_PX) / sizePx;
  return {
    sizePx,
    centreXPx: sizePx / 2,
    centreYPx: sizePx / 2,
    radiusPx:
      SOLAR_RADIUS_ARCSEC_AT_1AU / sunDistanceAu(observedMs) / plateScale,
  };
}

// ---------------------------------------------------------------------------
// Scene A twins (DESIGN.md §C2, §F1, §F3). The GLSL in src/lib/sun3d/shaders
// computes the same quantities; these are what the unit tests check.

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

export interface Sun3dImagePlanePoint {
  /** Towards solar west (image right), in solar radii. */
  x: number;
  /** Towards the projected solar north (image up), in solar radii. */
  y: number;
  /** The cosine of the angle between the surface normal and the Earth line. */
  mu: number;
}

/**
 * §C2: a surface point at Stonyhurst latitude φ and longitude λ (from the
 * central meridian) seen orthographically from Earth, whose heliographic
 * latitude is B0: x = cosφ sinλ, y = sinφ cosB0 − cosφ cosλ sinB0.
 */
export function sphereToImagePlane(
  latDeg: number,
  lonDeg: number,
  b0Deg: number,
): Sun3dImagePlanePoint {
  const lat = latDeg * DEG;
  const lon = lonDeg * DEG;
  const b0 = b0Deg * DEG;
  return {
    x: Math.cos(lat) * Math.sin(lon),
    y: Math.sin(lat) * Math.cos(b0) - Math.cos(lat) * Math.cos(lon) * Math.sin(b0),
    mu: Math.sin(lat) * Math.sin(b0) + Math.cos(lat) * Math.cos(lon) * Math.cos(b0),
  };
}

/** The frame pixel of a surface point: centre + (x, −y)·r☉ (pixel y grows downward). */
export function sphereToFramePixel(
  latDeg: number,
  lonDeg: number,
  frame: { diskX: number; diskY: number; diskR: number; b0: number },
): { px: number; py: number; mu: number } {
  const p = sphereToImagePlane(latDeg, lonDeg, frame.b0);
  return {
    px: frame.diskX + p.x * frame.diskR,
    py: frame.diskY - p.y * frame.diskR,
    mu: p.mu,
  };
}

/**
 * §C2 trust weight: the whole disk on the Earth line, narrowing to μ > ~0.3
 * as the camera turns away (`offAxis` 0 → 1), where one image pixel would
 * smear over a long strip of surface.
 */
export function trustWeight(mu: number, offAxis: number): number {
  const onAxis = smoothstep(-0.01, 0.05, mu);
  return onAxis * (1 + (smoothstep(0.08, 0.32, mu) - 1) * offAxis);
}

const COS_20 = Math.cos(20 * DEG);
const COS_55 = Math.cos(55 * DEG);

/**
 * How much of the off-limb corona plane to draw: it is a picture taken from
 * Earth, so it fades as the camera turns 20° to 55° away from the Earth line.
 * `cosView` is the cosine of that angle.
 */
export function coronaFacing(cosView: number): number {
  return smoothstep(COS_55, COS_20, cosView);
}

/** The §C2 knee: emission tops out below the bloom threshold (about 0.8). */
const KNEE = 0.74;

/**
 * The factor the §C2 soft knee applies to a colour of luminance `L`:
 * 0.74 · (1 − e^(−1.6 L / 0.74)) / L. Only a measured flare goes brighter.
 */
export function softKneeScale(luminance: number): number {
  const L = Math.max(luminance, 1e-4);
  return (KNEE * (1 - Math.exp((-1.6 * L) / KNEE))) / L;
}

/** LIVE scene A's flow clock runs at ×120 (the prototype's "How this is drawn"). */
export const SUN3D_FLOW_TIME_SCALE = 120;
/** Scene A wind runs from the surface to 7.5 R☉: a span of 6.5 R☉. */
export const WIND_A_SPAN_RSUN = 6.5;
/** Scene A's streak is the distance the wind travels in 5 minutes (§F1). */
export const WIND_A_STREAK_WINDOW_S = 300;

/**
 * §F1: the flow phase is the integral of v / span over the flow clock, held
 * in float64 and kept in [0, 1). A change of speed changes how fast it
 * advances, never where a particle is.
 */
export function advanceFlowPhase(
  phase: number,
  speedKmS: number,
  dtFlowSeconds: number,
  spanRsun: number,
): number {
  const next = phase + (speedKmS * dtFlowSeconds) / (spanRsun * SOLAR_RADIUS_KM);
  return next - Math.floor(next);
}

/**
 * The streak tail's phase: the head minus one window's travel, unwrapped, so
 * the shader never reads a wrap as a respawn.
 */
export function flowTail(
  phase: number,
  speedKmS: number,
  windowSeconds: number,
  spanRsun: number,
): number {
  return phase - (speedKmS * windowSeconds) / (spanRsun * SOLAR_RADIUS_KM);
}

/** The wind pPos's radius twin: r = 1 + fract(Φ + seed) · span, in R☉. */
export function windRadiusRsun(
  phase: number,
  seed: number,
  spanRsun: number,
): number {
  const p = phase + seed;
  return 1 + (p - Math.floor(p)) * spanRsun;
}
