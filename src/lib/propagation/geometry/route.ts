/**
 * Spherical route resolution for HF circuits (PROP-03, #949), implementing the
 * mathematical contract's M06.
 *
 * Conventions and units, stated once so no caller has to guess:
 *
 *  - The declared figure of the Earth is a sphere of radius
 *    `EARTH_RADIUS_KM = 6371`. This is the contract's declared adapter, not a
 *    geodetic model: no flattening, no geoid, no ellipsoidal azimuth.
 *  - Coordinates cross the boundary in **degrees** and are converted to
 *    radians immediately. Distances are **kilometres**. Angles held in a
 *    result are **radians** and named `...Rad`.
 *  - Any finite longitude is accepted. One outside [-180, 180] is first
 *    reduced by whole turns, exactly (`normaliseLongitudeDeg`), so 720.5 and
 *    0.5 are the same place to the last bit. A non-finite coordinate is not a
 *    place: it propagates as NaN through every number of the result rather
 *    than being repaired into a plausible one.
 *  - A route is resolved once and then sampled. For transmitter and receiver
 *    unit vectors `u` and `v`, `theta` is the central angle
 *    (`centralAngleRad`: the haversine below pi/2, `atan2(|u x v|, u . v)`
 *    from there), the short arc is `R theta` and the long arc is
 *    `R (2 pi - theta)`. The short tangent is
 *    `q = (v - (u.v) u) / sin theta` and the long tangent is `-q`. A sample at
 *    arc length `s` along the route is `r(s) = u cos(s/R) + q sin(s/R)`.
 *  - One formula serves the short and the long path. There is no polyline, no
 *    index rounding and no separate long-path code path, so a control point on
 *    the long route is exactly as accurate as one on the short route.
 *  - Latitude uses `atan2(z, hypot(x, y))`, avoiding `asin(z)` conditioning
 *    at a pole; longitude uses `atan2(y, x)` across the date line. At an exact
 *    terminal pole on an endpoint-derived polar route, the normalized stored
 *    terminal meridian is preserved.
 *    Polar sampling and this meridian convention require the resolver object
 *    (or its subarc descendant): copying/serializing only the public frame
 *    drops the private precision metadata and uses the legacy frame rotation.
 *
 * Degenerate endpoints are reported, never repaired. Coincident and antipodal
 * endpoints leave the great circle undetermined: through two coincident points
 * (or two antipodal points) run infinitely many great circles, so there is no
 * unique short or long path to return. M06 requires an explicit route azimuth
 * or an `ambiguous_geometry` result, and forbids inventing one. A zero-distance
 * request is additionally not a valid HF circuit request at all.
 */

export const EARTH_RADIUS_KM = 6371;

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

/**
 * Angular tolerance for calling two endpoints coincident or antipodal.
 *
 * 1e-9 rad is about 6.4 millimetres on this sphere, and far enough from
 * the double-precision noise floor of `atan2(|u x v|, u . v)` that the
 * classification is stable.
 */
export const DEGENERATE_ANGLE_RAD = 1e-9;

/**
 * Below this central angle the tangent is built from `chordVector` rather
 * than from `v` directly.
 *
 * Starting from `v` loses about eps / theta of the tangent's direction to
 * cancellation: 1e-8 rad for a pair a micro-degree apart, which sends a long
 * path 1e-6 degrees off its great circle (#2093), but under 1e-12 rad
 * (6e-11 degrees) from 1e-4 rad (640 m) up. The chord is accurate at any
 * separation. It is used below 1e-4 rad and, against the receiver antipode,
 * within 1e-4 rad of pi, so every route away from these endpoint limits,
 * including ground-wave section boundaries pinned at a 5e-12 rad tangency,
 * stays bit for bit what it was.
 */
const CHORD_START_MAX_ANGLE_RAD = 1e-4;

export type RouteDirection = "short" | "long";

export interface GeodeticPoint {
  readonly latitudeDeg: number;
  readonly longitudeDeg: number;
}

/** A unit vector on the declared sphere. Earth-centred, x through (0, 0). */
export interface UnitVector {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Why a pair of endpoints has no unique great circle.
 *
 * `coincident_endpoints` also covers the zero-distance case that M06 rejects
 * outright: a circuit whose two ends are the same place is not an HF circuit.
 */
export type AmbiguousRouteReason =
  "coincident_endpoints" | "antipodal_endpoints";

export interface ResolvedRoute {
  readonly kind: "resolved";
  readonly direction: RouteDirection;
  /** Angle subtended at the Earth's centre by the resolved arc, radians. */
  readonly arcAngleRad: number;
  /** Ground distance along the resolved arc, km. */
  readonly groundDistanceKm: number;
  /** Initial azimuth of the resolved arc at the transmitter, degrees 0..360. */
  readonly initialAzimuthDeg: number;
  /** Start of the arc. */
  readonly origin: UnitVector;
  /** Unit tangent at the origin, in the direction of travel. */
  readonly tangent: UnitVector;
  /**
   * True when the tangent was supplied by the caller as an azimuth because the
   * endpoints alone did not determine one. The route is then a choice, not a
   * derivation, and every number downstream inherits that.
   */
  readonly tangentFromAzimuth: boolean;
}

export interface AmbiguousRoute {
  readonly kind: "ambiguous_geometry";
  readonly reason: AmbiguousRouteReason;
  /** Human-readable detail, safe to surface. */
  readonly detail: string;
  /** Angle subtended by the endpoints, radians. 0 or pi, up to tolerance. */
  readonly arcAngleRad: number;
}

export type RouteResolution = ResolvedRoute | AmbiguousRoute;

export interface RouteOptions {
  readonly direction?: RouteDirection;
  /**
   * Initial azimuth at the transmitter, degrees clockwise from true north.
   *
   * Only consulted when the endpoints are degenerate. Supplying it converts an
   * `ambiguous_geometry` result into a resolved route whose `tangentFromAzimuth`
   * flag records that the direction was chosen rather than derived.
   */
  readonly azimuthDeg?: number;
}

/**
 * A longitude in degrees, reduced by whole turns into [-180, 180].
 *
 * Exact for every finite input: `%` on doubles returns the exact remainder,
 * and moving a remainder between 180 and 360 in magnitude by one turn is
 * exact too (Sterbenz). A longitude already in [-180, 180] is returned as it
 * is, bit for bit, including -180 and -0, so ordinary input is untouched.
 * Reducing in degrees before converting to radians matters: `lon * D2R`
 * first rounds a huge longitude to a radian value whose remainder mod 2 pi
 * has nothing left to do with the place the caller named. NaN and +/-Infinity
 * give NaN.
 */
export function normaliseLongitudeDeg(longitudeDeg: number): number {
  if (longitudeDeg >= -180 && longitudeDeg <= 180) return longitudeDeg;
  const remainder = longitudeDeg % 360;
  if (remainder > 180) return remainder - 360;
  if (remainder < -180) return remainder + 360;
  return remainder;
}

function normalisePoint(point: GeodeticPoint): GeodeticPoint {
  const longitudeDeg = normaliseLongitudeDeg(point.longitudeDeg);
  return Object.is(longitudeDeg, point.longitudeDeg)
    ? point
    : { latitudeDeg: point.latitudeDeg, longitudeDeg };
}

function toUnitVector(point: GeodeticPoint): UnitVector {
  const phi = point.latitudeDeg * D2R;
  const lambda = point.longitudeDeg * D2R;
  const cosPhi = Math.cos(phi);
  return {
    x: cosPhi * Math.cos(lambda),
    y: cosPhi * Math.sin(lambda),
    z: Math.sin(phi),
  };
}

/** Polar trig keeps the small colatitude in degrees until after subtraction.
 * A rounded radian near pi/2 has already lost digits of cos(latitude). */
function polarLatitude(latitudeDeg: number) {
  const colatitude = (90 - Math.abs(latitudeDeg)) * D2R;
  return {
    sin: Math.sign(latitudeDeg) * Math.cos(colatitude),
    cos: Math.sin(colatitude),
  };
}

// Two-word arithmetic is confined to polar sampling. A binary64 phase error
// near a pole is amplified by its tiny horizontal radius (#2841, sol round 2).
type Extended = readonly [number, number];
type ExtendedVector = readonly [Extended, Extended, Extended];
const PI_EXT: Extended = [Math.PI, 1.2246467991473532e-16];
function extAdd(a: Extended, b: Extended): Extended {
  const hi = a[0] + b[0];
  const v = hi - a[0];
  const low = a[0] - (hi - v) + (b[0] - v) + a[1] + b[1];
  const sum = hi + low;
  return [sum, low - (sum - hi)];
}
function extNeg(a: Extended): Extended {
  return [-a[0], -a[1]];
}
function extSub(a: Extended, b: Extended): Extended {
  return extAdd(a, extNeg(b));
}
function extMul(a: Extended, b: Extended): Extended {
  const hi = a[0] * b[0];
  const splitA = 134217729 * a[0],
    splitB = 134217729 * b[0];
  const ah = splitA - (splitA - a[0]),
    bh = splitB - (splitB - b[0]);
  const al = a[0] - ah,
    bl = b[0] - bh;
  const low =
    ah * bh -
    hi +
    ah * bl +
    al * bh +
    al * bl +
    a[0] * b[1] +
    a[1] * b[0] +
    a[1] * b[1];
  const sum = hi + low;
  return [sum, low - (sum - hi)];
}
function extDiv(a: Extended, b: Extended): Extended {
  const q = a[0] / b[0];
  const remainder = extSub(a, extMul([q, 0], b));
  return extAdd([q, 0], [(remainder[0] + remainder[1]) / b[0], 0]);
}
function extSqrt(a: Extended): Extended {
  let value: Extended = [Math.sqrt(a[0]), 0];
  for (let k = 0; k < 2; k++)
    value = extAdd(
      value,
      extDiv(extSub(a, extMul(value, value)), extMul([2, 0], value)),
    );
  return value;
}
function extTrig(angle: Extended): { sin: Extended; cos: Extended } {
  const quadrant = Math.round(angle[0] / (Math.PI / 2));
  const x = extSub(angle, extMul(PI_EXT, [quadrant / 2, 0]));
  const square = extNeg(extMul(x, x));
  let sin = x,
    cos: Extended = [1, 0],
    st = x,
    ct: Extended = [1, 0];
  for (let k = 1; k <= 16; k++) {
    st = extDiv(extMul(st, square), [2 * k * (2 * k + 1), 0]);
    ct = extDiv(extMul(ct, square), [(2 * k - 1) * (2 * k), 0]);
    sin = extAdd(sin, st);
    cos = extAdd(cos, ct);
  }
  switch (((quadrant % 4) + 4) % 4) {
    case 1:
      return { sin: cos, cos: extNeg(sin) };
    case 2:
      return { sin: extNeg(sin), cos: extNeg(cos) };
    case 3:
      return { sin: extNeg(cos), cos: sin };
    default:
      return { sin, cos };
  }
}
function extAtan2(y: Extended, x: Extended): Extended {
  const angle = Math.atan2(y[0], x[0]);
  const t = extTrig([angle, 0]);
  // The correction is O(epsilon); its cubic atan term is below two-word precision.
  return extAdd(
    [angle, 0],
    extDiv(
      extSub(extMul(y, t.cos), extMul(x, t.sin)),
      extAdd(extMul(x, t.cos), extMul(y, t.sin)),
    ),
  );
}
function extFrame(point: GeodeticPoint): ExtendedVector {
  const radians = extDiv(PI_EXT, [180, 0]);
  const colatitude = extTrig(
    extMul(extSub([90, 0], [Math.abs(point.latitudeDeg), 0]), radians),
  );
  const longitude = extTrig(extMul([point.longitudeDeg, 0], radians));
  return [
    extMul(colatitude.sin, longitude.cos),
    extMul(colatitude.sin, longitude.sin),
    extMul(colatitude.cos, [Math.sign(point.latitudeDeg), 0]),
  ];
}
function extCross(a: ExtendedVector, b: ExtendedVector): ExtendedVector {
  return [
    extSub(extMul(a[1], b[2]), extMul(a[2], b[1])),
    extSub(extMul(a[2], b[0]), extMul(a[0], b[2])),
    extSub(extMul(a[0], b[1]), extMul(a[1], b[0])),
  ];
}
function extDot(a: ExtendedVector, b: ExtendedVector): Extended {
  return extAdd(
    extAdd(extMul(a[0], b[0]), extMul(a[1], b[1])),
    extMul(a[2], b[2]),
  );
}
function extScale(a: ExtendedVector, factor: Extended): ExtendedVector {
  return [extMul(a[0], factor), extMul(a[1], factor), extMul(a[2], factor)];
}
function extUnit(a: ExtendedVector, magnitude: Extended): ExtendedVector {
  return [
    extDiv(a[0], magnitude),
    extDiv(a[1], magnitude),
    extDiv(a[2], magnitude),
  ];
}
function extendedPolar(tx: GeodeticPoint, rx: GeodeticPoint, long: boolean) {
  const origin = extFrame(tx),
    end = extFrame(rx),
    normal = extCross(origin, end);
  const magnitude = extSqrt(extDot(normal, normal));
  const shortAngle = extAtan2(magnitude, extDot(origin, end));
  const direction: Extended = [long ? -1 : 1, 0];
  const tangent = extScale(
    extUnit(extCross(normal, origin), magnitude),
    direction,
  );
  const reciprocal = extScale(
    extUnit(extCross(end, normal), magnitude),
    direction,
  );
  return {
    angle: long ? extSub(extMul(PI_EXT, [2, 0]), shortAngle) : shortAngle,
    origin,
    tangent,
    reciprocal: { origin: end, tangent: reciprocal },
  };
}
function extendedBasis(
  origin: ExtendedVector,
  tangent: ExtendedVector,
  angle: Extended,
  fraction: Extended,
) {
  const { sin, cos } = extTrig(extMul(angle, fraction));
  const rotate = (a: ExtendedVector, b: ExtendedVector) => {
    const values = a.map((v, i) => extAdd(extMul(v, cos), extMul(b[i], sin)));
    return {
      x: values[0][0] + values[0][1],
      y: values[1][0] + values[1][1],
      z: values[2][0] + values[2][1],
    };
  };
  return {
    origin: rotate(origin, tangent),
    tangent: rotate(tangent, [
      extNeg(origin[0]),
      extNeg(origin[1]),
      extNeg(origin[2]),
    ]),
  };
}

interface PolarRotation {
  extended: ReturnType<typeof extendedPolar>;
  rootDistanceKm: number;
  endpoints: { start: GeodeticPoint; end: GeodeticPoint };
  from: Extended;
  to: Extended;
  reciprocal: boolean;
}
// Private precision information; classification and the public arc stay unchanged.
const polarRotations = new WeakMap<ResolvedRoute, PolarRotation>();

/** Rotate the accurate small arc residual separately from whole half turns.
 * This avoids sin(pi)'s absolute rounding error at polar endpoints and
 * cos(pi/2)'s error at polar midpoints. */
function polarBasis(
  rotation: PolarRotation,
  fraction: Extended,
): { origin: UnitVector; tangent: UnitVector } {
  if (fraction[0] > 0.5 && rotation.reciprocal) {
    // Reconstruct from the closer terminal. At a near-polar receiver a
    // forward sum cancels order-one components; an accurately formed
    // reciprocal preserves its small horizontal coordinates and bearing.
    const basis = polarBasis(
      {
        ...rotation,
        extended: { ...rotation.extended, ...rotation.extended.reciprocal },
        reciprocal: false,
      },
      extSub([1, 0], fraction),
    );
    return { origin: basis.origin, tangent: scale(basis.tangent, -1) };
  }
  return extendedBasis(
    rotation.extended.origin,
    rotation.extended.tangent,
    rotation.extended.angle,
    fraction,
  );
}

/** Preserve the stored reference meridian at an exact terminal pole. */
function polarPoint(
  rotation: PolarRotation,
  fraction: Extended,
  origin: UnitVector,
): GeodeticPoint {
  const endpoint =
    fraction[0] === 0 && fraction[1] === 0
      ? rotation.endpoints?.start
      : fraction[0] === 1 && fraction[1] === 0
        ? rotation.endpoints?.end
        : undefined;
  if (endpoint)
    return {
      latitudeDeg: endpoint.latitudeDeg,
      longitudeDeg: endpoint.longitudeDeg,
    };
  return {
    latitudeDeg: Math.atan2(origin.z, Math.hypot(origin.x, origin.y)) * R2D,
    longitudeDeg: Math.atan2(origin.y, origin.x) * R2D,
  };
}

/** Conditioned small-coordinate spherical inverse for the polar class.
 * Near antipodes N = sin(phi1+phi2) - 2 sin(phi1) cos(phi2) sin(dlambda/2)^2;
 * near coincidence the sign of the second term is positive. */
function polarTangent(
  tx: GeodeticPoint,
  rx: GeodeticPoint,
  antipodal: boolean,
) {
  const a = polarLatitude(tx.latitudeDeg);
  const b = polarLatitude(rx.latitudeDeg);
  const longitudeDeg = antipodal
    ? antipodalLongitudeResidualDeg(tx.longitudeDeg, rx.longitudeDeg)
    : wrappedLongitudeDeltaDeg(tx.longitudeDeg, rx.longitudeDeg);
  const delta = longitudeDeg * D2R;
  const latitude =
    (antipodal
      ? rx.latitudeDeg + tx.latitudeDeg
      : rx.latitudeDeg - tx.latitudeDeg) * D2R;
  const sinDelta =
    longitudeDeg === 0 || Math.abs(longitudeDeg) === 180 ? 0 : Math.sin(delta);
  const east = (antipodal ? -1 : 1) * sinDelta * b.cos;
  const north =
    Math.sin(latitude) +
    (antipodal ? -2 : 2) * a.sin * b.cos * Math.sin(delta / 2) ** 2;
  const magnitude = Math.hypot(east, north);
  const lambda = tx.longitudeDeg * D2R;
  const cl = Math.cos(lambda);
  const sl = Math.sin(lambda);
  const n = north / magnitude;
  const e = east / magnitude;
  const origin = { x: a.cos * cl, y: a.cos * sl, z: a.sin };
  const tangent = {
    x: -n * a.sin * cl - e * sl,
    y: -n * a.sin * sl + e * cl,
    z: n * a.cos,
  };
  const radialDot =
    a.sin * b.sin +
    a.cos * b.cos * (antipodal ? -Math.cos(delta) : Math.cos(delta));
  return {
    origin,
    tangent,
    gap: Math.atan2(magnitude, Math.abs(radialDot)),
  };
}

function dot(a: UnitVector, b: UnitVector): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: UnitVector, b: UnitVector): UnitVector {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function norm(a: UnitVector): number {
  return Math.hypot(a.x, a.y, a.z);
}

function scale(a: UnitVector, k: number): UnitVector {
  return { x: a.x * k, y: a.y * k, z: a.z * k };
}

function subtract(a: UnitVector, b: UnitVector): UnitVector {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function add(a: UnitVector, b: UnitVector): UnitVector {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/**
 * Local east and north unit vectors at a point.
 *
 * At a geographic pole east and north are not defined by longitude, so the
 * longitude actually stored on the point is used as the reference meridian.
 * That is the same convention `atan2(y, x)` produces for a pole sample, which
 * keeps an azimuth-resolved route at a pole self-consistent.
 */
function localFrame(point: GeodeticPoint): {
  east: UnitVector;
  north: UnitVector;
} {
  const phi = point.latitudeDeg * D2R;
  const lambda = point.longitudeDeg * D2R;
  const sinPhi = Math.sin(phi);
  const cosPhi = Math.cos(phi);
  const sinLambda = Math.sin(lambda);
  const cosLambda = Math.cos(lambda);
  return {
    east: { x: -sinLambda, y: cosLambda, z: 0 },
    north: {
      x: -sinPhi * cosLambda,
      y: -sinPhi * sinLambda,
      z: cosPhi,
    },
  };
}

/** Normalize a known non-zero vector; the starting vector must be conditioned.
 * Orthogonalization removes a radial component, but cannot recover direction
 * digits already lost when nearly parallel endpoint vectors were subtracted. */
function normalise(a: UnitVector): UnitVector {
  const length = norm(a);
  return scale(a, 1 / length);
}

/**
 * `toDeg - fromDeg`, brought into (-180, 180] without losing the digits a
 * date-line crossing costs, for any finite pair of longitudes.
 *
 * Each operand is first reduced into [-180, 180] by `normaliseLongitudeDeg`,
 * exactly, so the subtraction below never spans more than one turn and two
 * huge opposite operands cannot overflow it. Across the date line the raw
 * difference is near +/-360, where one ulp is 5.7e-14 degrees, twice the ulp
 * of either operand, so `toDeg - fromDeg` rounds, and adding 360 back cannot
 * restore what was dropped. For a pair 4e-7 degrees apart that is a relative
 * error near 7e-8 in the chord's direction, which a long path carries a whole
 * turn of the globe to about 9e-7 degrees off its great circle (#2093).
 * Knuth's two-sum recovers the rounding error of the raw difference exactly;
 * the wrap by 360 is exact (Sterbenz) for any raw difference between 180 and
 * 360 in magnitude; adding the error back last rounds only once, at the
 * small result's own precision. That sum can round onto -180 (or the raw
 * difference be exactly -180), which is the same longitude as 180, so it is
 * moved there, exactly, to keep the interval half-open. When no wrap happens
 * the error is below half an ulp of the raw difference, so the result is that
 * difference bit for bit. A non-finite operand gives NaN.
 */
export function wrappedLongitudeDeltaDeg(
  fromDeg: number,
  toDeg: number,
): number {
  const from = normaliseLongitudeDeg(fromDeg);
  const to = normaliseLongitudeDeg(toDeg);
  const raw = to - from;
  const toPart = raw + from;
  const fromPart = toPart - raw;
  const roundingError = to - toPart - (from - fromPart);
  let wrapped = raw;
  if (raw > 180) wrapped = raw - 360;
  else if (raw < -180) wrapped = raw + 360;
  const delta = wrapped + roundingError;
  return delta <= -180 ? delta + 360 : delta;
}

/**
 * The chord `v - u` from the transmitter to the receiver, without subtracting
 * the two unit vectors.
 *
 * Subtracting `toUnitVector(rx) - toUnitVector(tx)` cancels: each component
 * carries a rounding error near 1e-16 that does not shrink with the chord, so
 * for a pair a micro-degree apart the chord's direction is wrong by about
 * 1e-16 / 2e-8, and a long path sampled from it lands 1e-6 degrees off its
 * own great circle (#2093). The half-angle identities below build every
 * component from `sin` of half the coordinate difference instead, so the
 * chord is accurate to its own relative precision however short it is. The
 * longitude difference comes from `wrappedLongitudeDeltaDeg`, so a pair
 * either side of the date line is as short, and as exact, here as it is on
 * the ground.
 */
function chordVector(
  tx: GeodeticPoint,
  rx: GeodeticPoint,
  longitudeDeltaDeg?: number,
): UnitVector {
  const deltaLonDeg =
    longitudeDeltaDeg ??
    wrappedLongitudeDeltaDeg(tx.longitudeDeg, rx.longitudeDeg);
  const halfDeltaPhi = ((rx.latitudeDeg - tx.latitudeDeg) * D2R) / 2;
  const halfDeltaLambda = (deltaLonDeg * D2R) / 2;
  const phi1 = tx.latitudeDeg * D2R;
  const lambda1 = tx.longitudeDeg * D2R;
  const lambda2 =
    longitudeDeltaDeg === undefined
      ? rx.longitudeDeg * D2R
      : lambda1 + deltaLonDeg * D2R;
  const midPhi = phi1 + halfDeltaPhi;
  const midLambda = lambda1 + halfDeltaLambda;
  const sinHalfPhi = Math.sin(halfDeltaPhi);
  const sinHalfLambda = Math.sin(halfDeltaLambda);
  // cos(phi2) - cos(phi1), cos(lambda2) - cos(lambda1), sin(lambda2) - sin(lambda1)
  const deltaCosPhi = -2 * Math.sin(midPhi) * sinHalfPhi;
  const deltaCosLambda = -2 * Math.sin(midLambda) * sinHalfLambda;
  const deltaSinLambda = 2 * Math.cos(midLambda) * sinHalfLambda;
  const cosPhi1 = Math.cos(phi1);
  return {
    x: deltaCosPhi * Math.cos(lambda2) + cosPhi1 * deltaCosLambda,
    y: deltaCosPhi * Math.sin(lambda2) + cosPhi1 * deltaSinLambda,
    z: 2 * Math.cos(midPhi) * sinHalfPhi,
  };
}

/** Small longitude residual from a half turn for reduced endpoints.
 * Two-sum retains the raw subtraction error; subtracting 180 first leaves
 * the residual accurate at its own precision instead of rounding near 180. */
function antipodalLongitudeResidualDeg(from: number, to: number): number {
  const raw = to - from;
  const toPart = raw + from;
  const fromPart = toPart - raw;
  const error = to - toPart - (from - fromPart);
  return (raw > 0 ? raw - 180 : raw + 180) + error;
}

/**
 * The central angle between two points, radians, in [0, pi]. This is the
 * single form every great-circle distance in the app is built on: the routes
 * here, `path.getDistance` and `bands.calculateGreatCircleDistance` (#2120).
 *
 * Neither textbook form is accurate everywhere, so each angle is read from
 * whichever is well-conditioned for it. The haversine, with the longitude
 * difference taken by `wrappedLongitudeDeltaDeg`, computes `a = |v - u|^2 / 4`
 * from small differences, so it keeps its relative precision however short
 * the arc and on either side of the date line; but its `sqrt(1 - a)` is
 * ill-conditioned toward the antipode (5.6e-9 relative off at 1e-6 degrees
 * from it, and NaN once `a` rounds above 1). `atan2(|u x v|, u . v)` is
 * accurate there, but each cross product component is a difference of two
 * products near 1 whose error near 1e-16 does not shrink with the angle, so
 * it is 2.5e-12 relative off at 1e-4 rad and 6e-8 off for a micro-degree pair.
 * The switch is read from that cross form itself, `c`, which is what
 * `resolveRoute` computed before (#2120): from `c >= Math.PI / 2` on, the
 * result is `c` bit for bit; below it, the haversine, capped at the double
 * just below `Math.PI / 2`. The two forms disagree by an ulp or two where they
 * meet, and switching on the sign of the rounded `u . v` let a farther point
 * come out an ulp shorter. With the switch on `c` and the cap, every angle
 * returned below the switch is smaller than every angle returned at or above
 * it, so the switch adds no step backwards of its own: a farther point can
 * come out shorter only where one of the two forms already does so alone.
 * Against a 50-digit reference over 3000 pairs log-uniform in the angle, the
 * worst relative error is 1.2e-15 up to 0.1 rad, 2.3e-15 up to pi/2 and
 * 2.0e-16 beyond, and the two forms agree to a few ulp where they meet.
 *
 * Defined at both degenerate pairs: a coincident pair gives exactly 0. An
 * antipodal pair gives pi to rounding: the stored doubles of an "exact"
 * antipode such as (0, 0) and (0, 180) are not quite antipodal, because
 * pi/180 has no exact double, and what comes back is the angle of the stored
 * pair, within an ulp of pi. Unlike `resolveRoute`, this does not report
 * those pairs as ambiguous: the distance between two points is well defined
 * even where the great circle through them is not. Longitudes are reduced as
 * in `resolveRoute`. A non-finite coordinate gives NaN.
 */
export function centralAngleRad(tx: GeodeticPoint, rx: GeodeticPoint): number {
  tx = normalisePoint(tx);
  rx = normalisePoint(rx);
  return centralAngleOf(
    tx,
    rx,
    crossFormAngle(toUnitVector(tx), toUnitVector(rx)),
  );
}

/**
 * `atan2(|u x v|, u . v)`, the angle `resolveRoute` used everywhere before
 * #2120. It still decides every threshold there (coincident, antipodal, the
 * chord start) and where `centralAngleRad` switches forms, so none of those
 * decisions moved when the returned angle did.
 */
function crossFormAngle(u: UnitVector, v: UnitVector): number {
  return Math.atan2(norm(cross(u, v)), dot(u, v));
}

/**
 * Why two points have no unique great circle, or null when they have one:
 * the test `resolveRoute` applies before it builds a route, within
 * `DEGENERATE_ANGLE_RAD` of coincident or of antipodal. Anything that needs
 * to know whether a pair has a direction at all, such as a displayed bearing,
 * asks here so that it agrees with the routes. A non-finite coordinate gives
 * null, as it gives `resolveRoute` a route of NaN.
 */
export function endpointDegeneracy(
  tx: GeodeticPoint,
  rx: GeodeticPoint,
): AmbiguousRouteReason | null {
  tx = normalisePoint(tx);
  rx = normalisePoint(rx);
  return degeneracyOf(crossFormAngle(toUnitVector(tx), toUnitVector(rx)));
}

function degeneracyOf(crossAngle: number): AmbiguousRouteReason | null {
  if (crossAngle < DEGENERATE_ANGLE_RAD) return "coincident_endpoints";
  if (Math.PI - crossAngle < DEGENERATE_ANGLE_RAD) return "antipodal_endpoints";
  return null;
}

/**
 * `cos` of a latitude in degrees, accurate to its own relative precision up
 * to the pole. `cos(lat * D2R)` is not: rounding `lat * D2R` near pi/2 costs
 * about eps * phi / (pi/2 - phi) of the result, 10 to 16 ulp of a distance
 * within a degree of a pole. `90 - |lat|` is exact from 45 degrees up
 * (Sterbenz), so the colatitude's sine carries no such loss. Below 45 degrees
 * it is `cos(lat * D2R)` as before.
 */
function cosLatitude(latitudeDeg: number): number {
  const magnitude = Math.abs(latitudeDeg);
  return magnitude > 45
    ? Math.sin((90 - magnitude) * D2R)
    : Math.cos(latitudeDeg * D2R);
}

/** The double just below `Math.PI / 2`, the haversine's cap. */
const BELOW_QUARTER_TURN_RAD = Math.PI / 2 - 2 ** -52;

/**
 * `centralAngleRad` for reduced points, given their `crossFormAngle`.
 */
function centralAngleOf(
  tx: GeodeticPoint,
  rx: GeodeticPoint,
  crossAngle: number,
): number {
  if (crossAngle >= Math.PI / 2) return crossAngle;
  const deltaPhi = (rx.latitudeDeg - tx.latitudeDeg) * D2R;
  const deltaLambda =
    wrappedLongitudeDeltaDeg(tx.longitudeDeg, rx.longitudeDeg) * D2R;
  const a =
    Math.sin(deltaPhi / 2) ** 2 +
    cosLatitude(tx.latitudeDeg) *
      cosLatitude(rx.latitudeDeg) *
      Math.sin(deltaLambda / 2) ** 2;
  return Math.min(
    2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)),
    BELOW_QUARTER_TURN_RAD,
  );
}

function azimuthDegOf(origin: GeodeticPoint, tangent: UnitVector): number {
  const { east, north } = localFrame(origin);
  const azimuth = Math.atan2(dot(tangent, east), dot(tangent, north)) * R2D;
  return (azimuth + 360) % 360;
}

/**
 * Resolve one great-circle route between two stations.
 *
 * Returns a discriminated union. A caller that reads `groundDistanceKm` or
 * samples the route must narrow on `kind === "resolved"` first; there is no
 * numeric fallback to read off an ambiguous result, deliberately.
 */
export function resolveRoute(
  tx: GeodeticPoint,
  rx: GeodeticPoint,
  options: RouteOptions = {},
): RouteResolution {
  const direction = options.direction ?? "short";
  // Every longitude below, in the unit vectors, the chord and the local frame
  // the azimuth is read in, is the reduced one (see `normaliseLongitudeDeg`).
  tx = normalisePoint(tx);
  rx = normalisePoint(rx);
  let u = toUnitVector(tx);
  const v = toUnitVector(rx);

  // The thresholds below read the cross form, as they did before #2120, so
  // which pairs are ambiguous and which tangent is built did not move; only
  // the arc angle reported comes from `centralAngleRad`'s switch.
  const crossAngle = crossFormAngle(u, v);
  const theta = centralAngleOf(tx, rx, crossAngle);

  const degeneracy = degeneracyOf(crossAngle);
  const coincident = degeneracy === "coincident_endpoints";
  const antipodal = degeneracy === "antipodal_endpoints";

  if ((coincident || antipodal) && options.azimuthDeg === undefined) {
    return {
      kind: "ambiguous_geometry",
      reason: coincident ? "coincident_endpoints" : "antipodal_endpoints",
      detail: coincident
        ? "The two endpoints are the same place to within 1e-9 rad. Infinitely " +
          "many great circles pass through a single point and a zero-distance " +
          "circuit is not a valid HF request. Supply an explicit route azimuth " +
          "to choose one."
        : "The two endpoints are antipodal to within 1e-9 rad. Infinitely many " +
          "great circles join a pair of antipodes, so neither the short nor the " +
          "long route is determined. Supply an explicit route azimuth to choose " +
          "one.",
      arcAngleRad: theta,
    };
  }

  let tangent: UnitVector;
  let tangentFromAzimuth = false;
  let polar: ReturnType<typeof polarTangent> | undefined;

  if (options.azimuthDeg !== undefined && (coincident || antipodal)) {
    const { east, north } = localFrame(tx);
    const azimuthRad = options.azimuthDeg * D2R;
    tangent = normalise(
      add(
        scale(north, Math.cos(azimuthRad)),
        scale(east, Math.sin(azimuthRad)),
      ),
    );
    tangentFromAzimuth = true;
  } else {
    // Two orthogonalization passes keep the final basis unit and perpendicular.
    // Start with a small, accurately formed chord at either endpoint limit:
    // near coincidence, v-u; near the antipode, -( (-v)-u ). Their tangential
    // projections agree with v in exact arithmetic. Starting directly from v
    // near pi loses O(epsilon / (pi-theta)) direction digits before either
    // orthogonalization pass can help (#2841).
    // Form the antipodal longitude residual BEFORE rounding a longitude
    // shifted by 180 degrees; otherwise that shift can erase the small offset.
    // Local-bearing error is amplified by small polar horizontal coordinates.
    // The endpoint envelope keeps colatitudes below 0.01 degrees accurate;
    // the near-meridian/near-polar-plane envelope extends conditioning beyond
    // the old 1e-4 cutoff, through a one-degree antipodal gap. Neither
    // conditioning choice participates in the frozen ambiguity policy above.
    const validLatitude = [tx.latitudeDeg, rx.latitudeDeg].every(
      (latitude) => Number.isFinite(latitude) && Math.abs(latitude) <= 90,
    );
    const polarEndpoint =
      validLatitude &&
      Math.max(Math.abs(tx.latitudeDeg), Math.abs(rx.latitudeDeg)) > 89.99;
    const normal = cross(u, v);
    const nearPolarPlane =
      Math.abs(normal.z) < Math.sin(0.2 * D2R) * norm(normal);
    const polarCrossing =
      validLatitude &&
      Math.PI - crossAngle < D2R &&
      (Math.abs(
        antipodalLongitudeResidualDeg(tx.longitudeDeg, rx.longitudeDeg),
      ) < 1e-6 ||
        nearPolarPlane);
    if (polarEndpoint || polarCrossing) {
      polar = polarTangent(tx, rx, crossAngle > Math.PI / 2);
      u = polar.origin;
      tangent = polar.tangent;
    } else {
      const start =
        crossAngle < CHORD_START_MAX_ANGLE_RAD
          ? chordVector(tx, rx)
          : Math.PI - crossAngle < CHORD_START_MAX_ANGLE_RAD
            ? scale(
                chordVector(
                  tx,
                  {
                    latitudeDeg: -rx.latitudeDeg,
                    longitudeDeg: tx.longitudeDeg,
                  },
                  antipodalLongitudeResidualDeg(
                    tx.longitudeDeg,
                    rx.longitudeDeg,
                  ),
                ),
                -1,
              )
            : v;
      const once = normalise(subtract(start, scale(u, dot(u, start))));
      tangent = normalise(subtract(once, scale(u, dot(u, once))));
    }
  }

  // Only a tangent derived from the endpoints has a reciprocal to take. When
  // the caller supplied the azimuth, the azimuth *is* the route's starting
  // direction, chosen precisely because a degenerate pair determines none;
  // negating it would send the circuit out on the reciprocal of the bearing
  // that was asked for. What separates the long route from the short one for
  // such a pair is the arc it covers, which `arcAngleRad` below expresses.
  const routeTangent =
    direction === "long" && !tangentFromAzimuth ? scale(tangent, -1) : tangent;

  // A coincident pair has theta = 0, so its "short" arc is zero length and its
  // "long" arc is the full circumference. An antipodal pair splits pi / pi.
  const arcAngleRad = direction === "long" ? 2 * Math.PI - theta : theta;

  const result: ResolvedRoute = {
    kind: "resolved",
    direction,
    arcAngleRad,
    groundDistanceKm: EARTH_RADIUS_KM * arcAngleRad,
    initialAzimuthDeg: azimuthDegOf(tx, routeTangent),
    origin: u,
    tangent: routeTangent,
    tangentFromAzimuth,
  };
  // Exact meridians need factored sampling near their pole crossings even
  // when their endpoint tangent is already accurate. Preserve the public
  // frame bits; condition only the sampling basis for these polar paths.
  const longitudeDelta = wrappedLongitudeDeltaDeg(
    tx.longitudeDeg,
    rx.longitudeDeg,
  );
  const meridianCrossing =
    Math.abs(longitudeDelta) === 180 ||
    (longitudeDelta === 0 && direction === "long");
  if (
    !polar &&
    !tangentFromAzimuth &&
    meridianCrossing &&
    [tx.latitudeDeg, rx.latitudeDeg].every(
      (latitude) => Number.isFinite(latitude) && Math.abs(latitude) <= 90,
    )
  ) {
    polar = polarTangent(tx, rx, crossAngle > Math.PI / 2);
  }
  const sampleNormal = cross(u, v);
  const polarPlane =
    Math.abs(sampleNormal.z) < Math.sin(0.2 * D2R) * norm(sampleNormal);
  if (
    !polar &&
    !tangentFromAzimuth &&
    polarPlane &&
    [tx.latitudeDeg, rx.latitudeDeg].every(
      (latitude) => Number.isFinite(latitude) && Math.abs(latitude) <= 90,
    )
  ) {
    polar = polarTangent(tx, rx, crossAngle > Math.PI / 2);
  }
  if (
    polar &&
    [tx.latitudeDeg, tx.longitudeDeg, rx.latitudeDeg, rx.longitudeDeg].every(
      Number.isFinite,
    )
  ) {
    // Keep the Cartesian coefficients in two words throughout the polar regime.
    // Binary64 terminal bases lose horizontal digits at interior extrema even
    // outside the former 0.01-degree longitude cutoff (#2841, sol round 3).
    const extended = extendedPolar(tx, rx, direction === "long");
    polarRotations.set(result, {
      extended,
      rootDistanceKm: result.groundDistanceKm,
      endpoints: {
        start: { latitudeDeg: tx.latitudeDeg, longitudeDeg: tx.longitudeDeg },
        end: { latitudeDeg: rx.latitudeDeg, longitudeDeg: rx.longitudeDeg },
      },
      from: [0, 0],
      to: [1, 0],
      reciprocal: true,
    });
  }
  return result;
}

/**
 * Sample a resolved route at arc length `sKm` from the transmitter.
 *
 * `r(s) = u cos(s/R) + q sin(s/R)`, exactly M06's path sample. `sKm` is not
 * clamped to the route: a caller that asks for a point beyond the receiver gets
 * the continuation of the same great circle, which is what a penetration point
 * near a hop end legitimately needs.
 */
export function routeSample(route: ResolvedRoute, sKm: number): GeodeticPoint {
  const rotation = polarRotations.get(route);
  if (rotation) {
    const fraction = extAdd(
      rotation.from,
      extDiv([sKm, 0], [rotation.rootDistanceKm, 0]),
    );
    const { origin } = polarBasis(rotation, fraction);
    return polarPoint(rotation, fraction, origin);
  }
  const s = sKm / EARTH_RADIUS_KM;
  const cosS = Math.cos(s);
  const sinS = Math.sin(s);
  const x = route.origin.x * cosS + route.tangent.x * sinS;
  const y = route.origin.y * cosS + route.tangent.y * sinS;
  const z = route.origin.z * cosS + route.tangent.z * sinS;
  return {
    latitudeDeg: Math.atan2(z, Math.hypot(x, y)) * R2D,
    longitudeDeg: Math.atan2(y, x) * R2D,
  };
}

/** Sample a resolved route at a fraction of its own length, 0 at tx, 1 at rx. */
export function routeSampleAtFraction(
  route: ResolvedRoute,
  fraction: number,
): GeodeticPoint {
  const rotation = polarRotations.get(route);
  if (rotation) {
    const rootFraction = extAdd(
      rotation.from,
      extMul(extSub(rotation.to, rotation.from), [fraction, 0]),
    );
    return polarPoint(
      rotation,
      rootFraction,
      polarBasis(rotation, rootFraction).origin,
    );
  }
  return routeSample(route, route.groundDistanceKm * fraction);
}

/**
 * The spherical midpoint of a resolved route.
 *
 * Named separately because it is the single most-misused quantity in this
 * codebase: the arithmetic mean of two coordinate pairs is not a midpoint and
 * is wrong by thousands of kilometres across the date line.
 */
export function routeMidpoint(route: ResolvedRoute): GeodeticPoint {
  return routeSample(route, route.groundDistanceKm / 2);
}

/**
 * The stretch of a resolved route from `fromRad` to `toRad` along it
 * (`0 <= fromRad <= toRad <= arcAngleRad`), as a route of its own, so that
 * whatever reads a route (a pack's coverage, a grid's cells) can read one
 * stretch of it (PROP-34b, #2169).
 *
 * The stretch starts at `r(fromRad) = o cos + t sin` with the tangent there,
 * `-o sin + t cos`: the same great circle, so a point `psi` along the stretch
 * is the point `fromRad + psi` along the route. Both are rotations of the
 * route's own orthonormal pair, so they stay unit and orthogonal to about
 * 1e-16 more than the route's own error. The ground distance is the route's
 * in proportion to the arc. `direction` and `tangentFromAzimuth` are the
 * route's: they say how the great circle was chosen, not how long the
 * stretch is. The whole route is returned as it is, not rebuilt.
 *
 * Polar rotation retains the exact ratio of the represented radian and public
 * arc in two-word arithmetic. A fraction multiplied into binary64 radians
 * may already have lost input precision: distinct fractions can name the same
 * radian. This function resolves that represented radian, not a recoverable
 * pre-multiplication fraction. Resolver objects carry the private precision
 * metadata; copying their public frame does not preserve it.
 */
export function routeSubArc(
  route: ResolvedRoute,
  fromRad: number,
  toRad: number,
): ResolvedRoute {
  if (fromRad === 0 && toRad === route.arcAngleRad) return route;
  const { origin: o, tangent: t } = route;
  const c = Math.cos(fromRad);
  const s = Math.sin(fromRad);
  const rotation = polarRotations.get(route);
  const from: Extended = rotation
    ? extAdd(
        rotation.from,
        extMul(
          extSub(rotation.to, rotation.from),
          extDiv([fromRad, 0], [route.arcAngleRad, 0]),
        ),
      )
    : [0, 0];
  const to: Extended = rotation
    ? extAdd(
        rotation.from,
        extMul(
          extSub(rotation.to, rotation.from),
          extDiv([toRad, 0], [route.arcAngleRad, 0]),
        ),
      )
    : [1, 0];
  const basis = rotation ? polarBasis(rotation, from) : undefined;
  const origin = basis?.origin ?? {
    x: o.x * c + t.x * s,
    y: o.y * c + t.y * s,
    z: o.z * c + t.z * s,
  };
  const tangent = basis?.tangent ?? {
    x: t.x * c - o.x * s,
    y: t.y * c - o.y * s,
    z: t.z * c - o.z * s,
  };
  const arcAngleRad = toRad - fromRad;
  const result: ResolvedRoute = {
    kind: "resolved",
    direction: route.direction,
    arcAngleRad,
    groundDistanceKm:
      route.arcAngleRad === 0
        ? 0
        : (arcAngleRad / route.arcAngleRad) * route.groundDistanceKm,
    initialAzimuthDeg: azimuthDegOf(
      rotation
        ? polarPoint(rotation, from, origin)
        : {
            latitudeDeg:
              Math.atan2(origin.z, Math.hypot(origin.x, origin.y)) * R2D,
            longitudeDeg: Math.atan2(origin.y, origin.x) * R2D,
          },
      tangent,
    ),
    origin,
    tangent,
    tangentFromAzimuth: route.tangentFromAzimuth,
  };
  if (rotation) polarRotations.set(result, { ...rotation, from, to });
  return result;
}
