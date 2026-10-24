/**
 * Path Analysis Utilities
 *
 * Calculates great circle paths, distances, bearings, and propagation estimates
 * between two points on Earth for radio communication analysis.
 */

import { isPointInDaylight } from "./sun";
import {
  type AmbiguousRouteReason,
  centralAngleRad,
  endpointDegeneracy,
  normaliseLongitudeDeg,
  resolveRoute,
  routeMidpoint,
  routeSampleAtFraction,
  type ResolvedRoute,
  type RouteDirection,
  type RouteResolution,
  wrappedLongitudeDeltaDeg,
} from "../propagation/geometry/route";

const EARTH_RADIUS_KM = 6371;
const EARTH_CIRCUMFERENCE_KM = 2 * Math.PI * EARTH_RADIUS_KM; // ~40,030 km
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface PathMetrics {
  shortPath: {
    distance: number; // km
    bearing: number; // degrees (0-360)
    reciprocal: number; // degrees (return bearing)
  };
  longPath: {
    distance: number; // km
    bearing: number; // degrees (0-360)
    reciprocal: number; // degrees
  };
  midpoint: {
    lat: number;
    lon: number;
  };
  hops: number; // Estimated F-layer hops
  difficulty: 1 | 2 | 3 | 4 | 5; // 1=easy, 5=very difficult
}

export interface PathPoint {
  lat: number;
  lon: number;
  fraction: number; // 0 = start, 1 = end
}

/**
 * The great circle distance between two points, km.
 *
 * Like every function here, it takes any finite longitude: each is reduced by
 * whole turns into [-180, 180] (`normaliseLongitudeDeg`, exact, and the
 * identity on that range), so a longitude several turns out names the same
 * place and two huge opposite ones cannot overflow into a meaningless angle.
 *
 * The angle is `centralAngleRad`, the route geometry's own, so this, the
 * engine's `resolveRoute` and `bands.calculateGreatCircleDistance` cannot
 * disagree. It replaced a haversine that was 5.6e-9 relative off within a
 * micro-degree of antipodal and, across the date line, lost the digits of a
 * longitude difference taken near +/-360 (#2120). A coincident pair gives 0
 * and an antipodal pair half the circumference, to rounding.
 */
export function getDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  return (
    EARTH_RADIUS_KM *
    centralAngleRad(
      { latitudeDeg: lat1, longitudeDeg: lon1 },
      { latitudeDeg: lat2, longitudeDeg: lon2 },
    )
  );
}

/**
 * Calculate the initial bearing (forward azimuth) from point 1 to point 2.
 *
 * `atan2(y, x)` with `y = sin(dLambda) cos(phi2)` and `x` in the form that
 * keeps its digits for a short pair (#2120). The textbook
 * `cos(phi1) sin(phi2) - sin(phi1) cos(phi2) cos(dLambda)` is a difference of
 * two terms near 1 for a pair a micro-degree apart, so it loses about
 * eps / theta of the bearing: 1e-7 to 2.5e-6 degrees on such a pair. It
 * equals `sin(dPhi) + 2 sin(phi1) cos(phi2) sin^2(dLambda / 2)` exactly, and
 * that form is built from the small differences themselves. The longitude
 * difference is `wrappedLongitudeDeltaDeg`, exact for any finite pair, so a
 * pair either side of the date line keeps the digits a raw `lon2 - lon1` near
 * +/-360 drops. On such pairs the result agrees with `resolveRoute`'s
 * azimuth to about 3e-14 degrees.
 *
 * A pair with no unique great circle has no bearing: from a point's antipode
 * every direction leads to it, and from the point itself none does. There the
 * number this returns is rounding noise (90 or 140 degrees for the same
 * antipode, depending on the formula's roundoff). Anything that shows a
 * bearing to a person reads `resolveBearing`, which says so in words.
 */
export function getBearing(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const deltaPhi = (lat2 - lat1) * DEG_TO_RAD;
  const deltaLambda = wrappedLongitudeDeltaDeg(lon1, lon2) * DEG_TO_RAD;

  const y = Math.sin(deltaLambda) * Math.cos(phi2);
  const x =
    Math.sin(deltaPhi) +
    2 * Math.sin(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) ** 2;

  const bearing = Math.atan2(y, x) * RAD_TO_DEG;
  return (bearing + 360) % 360;
}

/**
 * Midpoint of a great circle path.
 *
 * Delegates to `resolveRoute`, which owns the spherical geometry, so this
 * module and the propagation engine cannot disagree about where the middle of
 * a circuit is. Two endpoints that are coincident or antipodal determine no
 * great circle and therefore no midpoint; rather than return whichever point
 * the floating-point noise in an `atan2(0, 0)` happens to produce, this
 * returns the first endpoint. Callers that need to distinguish the two cases
 * should use `resolveRoute` directly and narrow on its result.
 */
export function getMidpoint(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): { lat: number; lon: number } {
  const route = resolveRoute(
    { latitudeDeg: lat1, longitudeDeg: lon1 },
    { latitudeDeg: lat2, longitudeDeg: lon2 },
  );
  if (route.kind !== "resolved") {
    return { lat: lat1, lon: normaliseLongitudeDeg(lon1) };
  }
  const midpoint = routeMidpoint(route);
  return { lat: midpoint.latitudeDeg, lon: midpoint.longitudeDeg };
}

/**
 * The midpoint of one leg, short or long (#3510 (c)): the short path's is
 * `getMidpoint`'s, the long path's is half way round the other way (the short
 * midpoint's antipode). A pair with no great circle gives the first endpoint,
 * as `getMidpoint` does.
 */
export function getLegMidpoint(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  leg: RouteDirection,
): { lat: number; lon: number } {
  const route = resolvePathRoute(lat1, lon1, lat2, lon2, leg);
  if (route.kind !== "resolved") {
    return { lat: lat1, lon: normaliseLongitudeDeg(lon1) };
  }
  const midpoint = routeMidpoint(route);
  return { lat: midpoint.latitudeDeg, lon: midpoint.longitudeDeg };
}

/**
 * Resolve the great circle between two points, short or long, through
 * `resolveRoute`, the geometry the propagation engine routes on.
 *
 * This is the one check for whether a pair has a line to draw at all. A
 * coincident or exactly antipodal pair (within `DEGENERATE_ANGLE_RAD`) comes
 * back `ambiguous_geometry`: no great circle is determined, so a caller that
 * lifts its line off the globe (an arc height, a hop parabola) must narrow on
 * `kind === "resolved"` and draw nothing otherwise. Elevation applied to
 * collapsed samples is a radial spike, not "no line". A resolved route also
 * carries its own `arcAngleRad` and `groundDistanceKm`, stable up to the
 * antipode, so the caller needs no haversine of its own (#2093).
 */
export function resolvePathRoute(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  direction: RouteDirection = "short",
): RouteResolution {
  return resolveRoute(
    { latitudeDeg: lat1, longitudeDeg: lon1 },
    { latitudeDeg: lat2, longitudeDeg: lon2 },
    { direction },
  );
}

/** `numPoints + 1` evenly spaced samples of a resolved route, both ends included. */
export function samplePathRoute(
  route: ResolvedRoute,
  numPoints: number,
): PathPoint[] {
  const points: PathPoint[] = [];
  for (let i = 0; i <= numPoints; i++) {
    const fraction = i / numPoints;
    const point = routeSampleAtFraction(route, fraction);
    points.push({
      lat: point.latitudeDeg,
      lon: point.longitudeDeg,
      fraction,
    });
  }
  return points;
}

/**
 * `samplePathRoute`, except that a pair with no unique great circle
 * (coincident or antipodal to within `DEGENERATE_ANGLE_RAD`) gets every
 * sample on the first endpoint, the same answer `getMidpoint` gives: a
 * ground-level line through them has no length, and the array keeps its
 * length so a caller that indexes into it stays safe.
 */
function sampleResolution(
  route: RouteResolution,
  lat1: number,
  lon1: number,
  numPoints: number,
): PathPoint[] {
  if (route.kind === "resolved") {
    return samplePathRoute(route, numPoints);
  }
  const points: PathPoint[] = [];
  const lon = normaliseLongitudeDeg(lon1);
  for (let i = 0; i <= numPoints; i++) {
    points.push({ lat: lat1, lon, fraction: i / numPoints });
  }
  return points;
}

/**
 * Generate points along the short great circle path for visualization.
 *
 * Sampled from `resolveRoute`, so the drawn line is the engine's route
 * (#2093). The central angle there is `atan2(|u x v|, u . v)`, which stays
 * accurate up to the antipode; the haversine and slerp this replaced rounded
 * the angle to pi about a micro-degree short of antipodal and then divided by
 * sin(pi), which put every sample near a pole. Coincident and exactly
 * antipodal pairs have no unique great circle: every sample is the first
 * endpoint (see `sampleResolution`). That is only "no line" for a line drawn
 * at one height; a caller that lifts the line must check `resolvePathRoute`
 * first.
 */
export function getPathPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  numPoints: number = 100,
): PathPoint[] {
  return sampleResolution(
    resolvePathRoute(lat1, lon1, lat2, lon2, "short"),
    lat1,
    lon1,
    numPoints,
  );
}

/** An F-layer hop's typical ground length for the hop estimate, km. */
const F_HOP_ESTIMATE_KM = 3000;

/**
 * Where the hop estimate stops, km: P.533-14's section 5.2 limit. Past it the
 * hop count is section 5.3.1's division (#1965), which only the long-path
 * engine's record carries. This is `SECTION_5_2_MAX_KM` in
 * `pathPrediction.ts` (pinned equal by test), not imported from there so this
 * module stays out of the target-path chunk.
 */
export const HOP_ESTIMATE_MAX_KM = 7000;

/**
 * The F-layer hop estimate for a path of `distanceKm` along the direction
 * shown, or null past 7 000 km, where a surface without the routed record
 * shows no count rather than a second one that disagrees with it (#1965).
 */
export function estimatedHopCount(distanceKm: number): number | null {
  return distanceKm > HOP_ESTIMATE_MAX_KM
    ? null
    : Math.ceil(distanceKm / F_HOP_ESTIMATE_KM);
}

/**
 * Difficulty rating for a path of `distanceKm` along the leg shown:
 * 1 = easy, 5 = extreme DX. Every readout that names a leg rates that leg,
 * so a long path is never shown beside its short path's rating (#3507).
 */
export function pathDifficulty(distanceKm: number): 1 | 2 | 3 | 4 | 5 {
  if (distanceKm < 2000) return 1;
  if (distanceKm < 5000) return 2;
  if (distanceKm < 10000) return 3;
  if (distanceKm < 15000) return 4;
  return 5;
}

/**
 * Calculate full path metrics between two points
 */
export function getPathMetrics(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): PathMetrics {
  const shortDistance = getDistance(lat1, lon1, lat2, lon2);
  const shortBearing = getBearing(lat1, lon1, lat2, lon2);
  const shortReciprocal = getBearing(lat2, lon2, lat1, lon1);

  // Long path goes the other way around Earth
  const longDistance = 2 * Math.PI * EARTH_RADIUS_KM - shortDistance;
  const longBearing = (shortBearing + 180) % 360;
  const longReciprocal = (shortReciprocal + 180) % 360;

  const midpoint = getMidpoint(lat1, lon1, lat2, lon2);

  // Estimate F-layer hops (average hop ~3000km at typical angles)
  const hops = Math.ceil(shortDistance / F_HOP_ESTIMATE_KM);

  const difficulty = pathDifficulty(shortDistance);

  return {
    shortPath: {
      distance: shortDistance,
      bearing: shortBearing,
      reciprocal: shortReciprocal,
    },
    longPath: {
      distance: longDistance,
      bearing: longBearing,
      reciprocal: longReciprocal,
    },
    midpoint,
    hops,
    difficulty,
  };
}

/**
 * Format bearing as compass direction
 */
export function formatBearing(bearing: number): string {
  const directions = [
    "N",
    "NNE",
    "NE",
    "ENE",
    "E",
    "ESE",
    "SE",
    "SSE",
    "S",
    "SSW",
    "SW",
    "WSW",
    "W",
    "WNW",
    "NW",
    "NNW",
  ];
  const index = Math.round(bearing / 22.5) % 16;
  return directions[index];
}

/**
 * The initial bearing from point 1 to point 2, or why there is none.
 *
 * Undetermined exactly where `resolveRoute` reports `ambiguous_geometry`
 * (`endpointDegeneracy`): the two points within 1e-9 rad (6.371 mm) of the same
 * place or of each other's antipode. Otherwise it is `getBearing`.
 */
export type BearingResolution =
  | { readonly kind: "determined"; readonly bearingDeg: number }
  | { readonly kind: "undetermined"; readonly reason: AmbiguousRouteReason };

export function resolveBearing(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  direction: RouteDirection = "short",
): BearingResolution {
  const reason = endpointDegeneracy(
    { latitudeDeg: lat1, longitudeDeg: lon1 },
    { latitudeDeg: lat2, longitudeDeg: lon2 },
  );
  return reason === null
    ? {
        kind: "determined",
        bearingDeg:
          (getBearing(lat1, lon1, lat2, lon2) +
            (direction === "long" ? 180 : 0)) %
          360,
      }
    : { kind: "undetermined", reason };
}

/** The words shown in place of a bearing that `resolveBearing` cannot give. */
export function describeUndeterminedBearing(
  reason: AmbiguousRouteReason,
): string {
  return reason === "antipodal_endpoints"
    ? "any direction (antipode)"
    : "same location";
}

/** Single-value map readouts describe SP when both legs are selected. */
export function selectedPathReadout(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  pathMode: "short" | "long" | "both",
) {
  const direction = pathMode === "long" ? "long" : "short";
  const distance = getDistance(lat1, lon1, lat2, lon2);
  const resolution = resolveBearing(lat1, lon1, lat2, lon2, direction);
  const bearing =
    resolution.kind === "determined" ? resolution.bearingDeg : undefined;
  const selectedDistance =
    direction === "long" ? EARTH_CIRCUMFERENCE_KM - distance : distance;
  return {
    direction: direction === "long" ? ("LP" as const) : ("SP" as const),
    distance: selectedDistance,
    difficulty: pathDifficulty(selectedDistance),
    bearing,
    bearingWords:
      bearing === undefined && resolution.kind === "undetermined"
        ? describeUndeterminedBearing(resolution.reason)
        : `${Math.round(bearing!)}° ${formatBearing(bearing!)}`,
  };
}

/**
 * Format distance in kilometers
 */
export function formatDistance(km: number): string {
  if (km < 1000) {
    return `${Math.round(km).toLocaleString()} km`;
  }
  return `${(km / 1000).toFixed(1)}k km`;
}

/**
 * Get long path distance from short path distance
 * Long path = Earth circumference - short path
 */
export function getLongPathDistance(shortPathKm: number): number {
  return EARTH_CIRCUMFERENCE_KM - shortPathKm;
}

/**
 * Get long path bearing from short path bearing
 * Long path bearing is opposite direction (180 degrees offset)
 */
export function getLongPathBearing(shortPathBearing: number): number {
  return (shortPathBearing + 180) % 360;
}

/**
 * Generate points along the long path (opposite direction around Earth).
 * Uses more points by default for smooth rendering since the long path is
 * longer.
 *
 * The same route as `getPathPoints`, resolved the other way round, so the
 * short and long lines lie on one great circle (#2093). Coincident and
 * exactly antipodal pairs have no unique great circle, so their long path is
 * no more determined than their short one: every sample is the first
 * endpoint.
 */
export function getLongPathPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  numPoints: number = 150,
): PathPoint[] {
  return sampleResolution(
    resolvePathRoute(lat1, lon1, lat2, lon2, "long"),
    lat1,
    lon1,
    numPoints,
  );
}

/**
 * The ground points of a path split into `hops` equal hops, both ends
 * included: `hops + 1` points on the leg's own great circle, the short one or
 * the long one the other way around the Earth (#1965).
 *
 * Sampled from `resolveRoute`, the geometry the engine routes the leg on, so
 * the bounces shown are the engine's bounces. Unlike `getPathPoints`, a pair
 * the engine cannot route (coincident or antipodal, no unique great circle)
 * has no ground points rather than collapsed ones: there are no bounces to
 * place.
 */
export function routeGroundPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  hops: number,
  leg: "short" | "long",
): PathPoint[] {
  if (hops < 1) return [];
  const route = resolvePathRoute(lat1, lon1, lat2, lon2, leg);
  return route.kind === "resolved" ? samplePathRoute(route, hops) : [];
}

/**
 * The ground reflection points of a path split into `hops` equal hops: the
 * `hops - 1` points between the hops, from `routeGroundPoints`. Never a
 * straight line in latitude and longitude, which leaves the great circle: on
 * San Francisco to Tokyo it runs east across America and Asia instead of
 * over the North Pacific.
 */
export function hopReflectionPoints(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  hops: number,
  leg: "short" | "long",
): PathPoint[] {
  if (hops < 2) return [];
  return routeGroundPoints(lat1, lon1, lat2, lon2, hops, leg).slice(1, hops);
}

/**
 * Calculate path illumination percentage (how much of the leg is in
 * daylight), from 21 samples of the same route `getPathPoints` draws, each
 * day where the Sun's centre is above its horizon (`isPointInDaylight`).
 *
 * The two pairs with no unique great circle have defined results:
 *  - coincident: the path is the station itself, so the result is its own
 *    daylight, 0 or 100;
 *  - exactly antipodal: 50. Sample k of the half circle leaving on tangent q
 *    is the antipode of sample 20 - k of the half circle leaving on -q, and
 *    the horizon test puts a point and its antipode on opposite sides (one
 *    sees the Sun's centre above the horizon only if the other sees it below),
 *    so the two directions' percentages sum to 100 and their average over
 *    every great circle through the pair is 50.
 */
export function getPathIllumination(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
  date: Date,
  direction: RouteDirection = "short",
): number {
  const route = resolvePathRoute(lat1, lon1, lat2, lon2, direction);
  if (
    route.kind === "ambiguous_geometry" &&
    route.reason === "antipodal_endpoints"
  ) {
    return 50;
  }
  const points = sampleResolution(route, lat1, lon1, 20);
  // Each sample's own day test, the almanac's and the day/night strip's
  // (`instantaneousSunPosition`, #3510 W7): the Sun's centre above the
  // ground horizon there, not the ionosphere's.
  const daylightCount = points.filter((point) =>
    isPointInDaylight(point.lat, point.lon, date),
  ).length;
  return (daylightCount / points.length) * 100;
}
