/**
 * Instantaneous geometric solar zenith angle for the A06 regime thresholds
 * (PROP-36, #1004).
 *
 * The day / twilight / night decision is a physical illumination test: is the
 * Sun above the ground horizon, and is the D-region column in the Earth's
 * shadow. It needs the Sun's actual position at the instant. The shared
 * climatology's `ionosphere/solar.ts` is the P.533 monthly-median routine,
 * kept bit-exact for foE parity: it warps the calendar between monthly anchors
 * and is not a general solar-position model (up to 0.74 degree of zenith off
 * NOAA/Meeus over 2015-2030), so it stays with the climatology and is not used
 * here (#2461 review, Codex P2).
 *
 * The algorithm is the low-precision solar position of J. Meeus, Astronomical
 * Algorithms (2nd ed., 1998), chapters 25 and 28, as the NOAA Solar
 * Calculator uses it: geometric mean longitude and anomaly, equation of the
 * centre, the radius vector, apparent longitude with the nutation/aberration
 * term in Omega,
 * corrected obliquity, and the equation of time. Its stated accuracy is about
 * 0.01 degree. Time is taken as UT for T (the ~70 s of Delta T moves the
 * solar longitude by under 0.001 degree). No refraction is applied: the
 * thresholds are geometric.
 *
 * The parity oracle is JPL Horizons (airless apparent elevation of the Sun at
 * a geodetic site), recorded in `fixtures/geometry/horizons-sun-elevation.json`.
 */

const DEG = Math.PI / 180;

/** Julian day (UT) of an instant. */
export function julianDayUt(instant: Date): number {
  return instant.getTime() / 86_400_000 + 2_440_587.5;
}

export interface SolarPosition {
  /** Apparent declination, degrees. */
  readonly declinationDeg: number;
  /** Equation of time, minutes (apparent minus mean solar time). */
  readonly equationOfTimeMinutes: number;
  /** Apparent geocentric ecliptic longitude, degrees in [0, 360). */
  readonly apparentLongitudeDeg: number;
  /** Sun-Earth distance (the radius vector), AU. */
  readonly distanceAu: number;
}

/** The Sun's declination, equation of time, apparent longitude and distance
 * at an instant. */
export function solarPosition(instant: Date): SolarPosition {
  const t = (julianDayUt(instant) - 2_451_545.0) / 36_525;
  const l0 =
    (((280.46646 + t * (36_000.76983 + 0.0003032 * t)) % 360) + 360) % 360;
  const m = 357.52911 + t * (35_999.05029 - 0.0001537 * t);
  const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
  const mr = m * DEG;
  const centre =
    Math.sin(mr) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
    Math.sin(2 * mr) * (0.019993 - 0.000101 * t) +
    Math.sin(3 * mr) * 0.000289;
  const trueLongitude = l0 + centre;
  const distanceAu =
    (1.000001018 * (1 - e * e)) / (1 + e * Math.cos(mr + centre * DEG));
  const omega = 125.04 - 1934.136 * t;
  const apparentLongitude =
    trueLongitude - 0.00569 - 0.00478 * Math.sin(omega * DEG);
  const meanObliquity =
    23 +
    (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
  const obliquity = meanObliquity + 0.00256 * Math.cos(omega * DEG);
  const declinationDeg =
    Math.asin(Math.sin(obliquity * DEG) * Math.sin(apparentLongitude * DEG)) /
    DEG;
  const y = Math.tan((obliquity / 2) * DEG) ** 2;
  const l0r = l0 * DEG;
  const equationOfTimeMinutes =
    (4 / DEG) *
    (y * Math.sin(2 * l0r) -
      2 * e * Math.sin(mr) +
      4 * e * y * Math.sin(mr) * Math.cos(2 * l0r) -
      0.5 * y * y * Math.sin(4 * l0r) -
      1.25 * e * e * Math.sin(2 * mr));
  return {
    declinationDeg,
    equationOfTimeMinutes,
    apparentLongitudeDeg: ((apparentLongitude % 360) + 360) % 360,
    distanceAu,
  };
}

interface MotionBound {
  /** Uniform absolute bounds on a quantity and its first two ms derivatives. */
  value: number;
  first: number;
  second: number;
  /** Forward evaluation-error allowance, including Julian-day rounding. */
  error: number;
}

const constantBound = (value: number): MotionBound => ({
  value: Math.abs(value),
  first: 0,
  second: 0,
  error: 0,
});
const addBounds = (...terms: MotionBound[]): MotionBound =>
  terms.reduce(
    (a, b) => ({
      value: a.value + b.value,
      first: a.first + b.first,
      second: a.second + b.second,
      error: a.error + b.error + Number.EPSILON * (a.value + b.value),
    }),
    constantBound(0),
  );
const multiplyBounds = (a: MotionBound, b: MotionBound): MotionBound => ({
  value: a.value * b.value,
  first: a.first * b.value + a.value * b.first,
  second: a.second * b.value + 2 * a.first * b.first + a.value * b.second,
  error:
    a.error * b.value +
    a.value * b.error +
    a.error * b.error +
    Number.EPSILON * a.value * b.value,
});
const scaleBound = (a: MotionBound, factor: number) =>
  multiplyBounds(a, constantBound(factor));
const sinBound = (a: MotionBound): MotionBound => ({
  value: Math.min(1, a.value),
  first: a.first,
  second: a.first ** 2 + a.second,
  error: a.error + 2 * Number.EPSILON,
});
const cosBound = (a: MotionBound): MotionBound => ({
  ...sinBound(a),
  value: 1,
});
function tanBound(a: MotionBound): MotionBound {
  // The preceding asinBound requires obliquity's bound < 1 radian;
  // this half-obliquity therefore cannot approach tan's singularity.
  const value = Math.tan(a.value);
  const secSquared = 1 + value ** 2;
  return {
    value,
    first: secSquared * a.first,
    second: secSquared * (a.second + 2 * value * a.first ** 2),
    error: secSquared * a.error + 2 * Number.EPSILON * value,
  };
}
function asinBound(a: MotionBound): MotionBound {
  if (a.value + a.error >= 1)
    throw new RangeError(
      "Solar motion bound crosses a declination singularity",
    );
  const denominator = Math.sqrt(1 - (a.value + a.error) ** 2);
  return {
    value: Math.asin(a.value),
    first: a.first / denominator,
    second:
      a.second / denominator + (a.value * a.first ** 2) / denominator ** 3,
    error: a.error / denominator + 2 * Number.EPSILON * Math.asin(a.value),
  };
}

/**
 * Uniform |d² sin(elevation)/dt²| bound on [start, end], in ms⁻².
 *
 * This is interval majorant arithmetic, not sampled/finite-difference rates.
 * Each operation applies the product/chain rule to absolute value, first-
 * and second-derivative bounds. Coefficients below round the corresponding
 * solarPosition coefficients OUTWARD; signs can be dropped in a majorant.
 * Angle wrapping is immaterial inside sin/cos. No assumption about separation
 * of stationary points enters the bound, including annual/diurnal cancellation.
 * Forward error uses one full EPSILON per basic operation and two per trig
 * operation, in addition to the explicitly propagated Julian-day error.
 * Changes to the ephemeris above must retain these coefficient majorants.
 */
export function solarSineElevationMotionBounds(
  latitudeDeg: number,
  longitudeDeg: number,
  start: Date,
  end: Date,
): { curvature: number; numericalError: number } {
  const t: MotionBound = {
    value: Math.max(
      ...[start, end].map((at) =>
        Math.abs((julianDayUt(at) - 2_451_545) / 36_525),
      ),
    ),
    first: 1 / (36_525 * 86_400_000),
    second: 0,
    error: Math.max(
      ...[start, end].map((at) => {
        const days = at.getTime() / 86_400_000;
        const jd = julianDayUt(at);
        return (
          (Number.EPSILON *
            (Math.abs(days) + Math.abs(jd) + 2 * Math.abs(jd - 2_451_545))) /
          36_525
        );
      }),
    ),
  };
  const c = constantBound;
  const add = addBounds;
  const mul = multiplyBounds;
  const scale = scaleBound;
  const l0 = add(c(281), mul(t, add(c(36_001), scale(t, 0.000304))));
  const m = scale(add(c(358), mul(t, add(c(36_000), scale(t, 0.000154)))), DEG);
  const e = add(c(0.01671), mul(t, add(c(0.00004204), scale(t, 0.000000127))));
  const centre = add(
    mul(
      sinBound(m),
      add(c(1.915), mul(t, add(c(0.00482), scale(t, 0.0000141)))),
    ),
    mul(sinBound(scale(m, 2)), add(c(0.02), scale(t, 0.000102))),
    scale(sinBound(scale(m, 3)), 0.00029),
  );
  const omega = scale(add(c(126), scale(t, 1935)), DEG);
  const longitude = scale(
    add(l0, centre, c(0.0057), scale(sinBound(omega), 0.0048)),
    DEG,
  );
  const obliquity = scale(
    add(
      c(23 + 26 / 60 + 21.448 / 3600),
      scale(
        mul(t, add(c(46.815), mul(t, add(c(0.00059), scale(t, 0.001813))))),
        1 / 3600,
      ),
      scale(cosBound(omega), 0.00256),
    ),
    DEG,
  );
  const dec = asinBound(mul(sinBound(obliquity), sinBound(longitude)));
  const tangent = tanBound(scale(obliquity, 0.5));
  const y = mul(tangent, tangent);
  const l0r = scale(l0, DEG);
  const equation = scale(
    add(
      mul(y, sinBound(scale(l0r, 2))),
      scale(mul(e, sinBound(m)), 2),
      scale(mul(mul(e, y), mul(sinBound(m), cosBound(scale(l0r, 2)))), 4),
      scale(mul(mul(y, y), sinBound(scale(l0r, 4))), 0.5),
      scale(mul(mul(e, e), sinBound(scale(m, 2))), 1.25),
    ),
    4 / DEG,
  );
  const hourFirst = ((1 / 60_000 + equation.first) * DEG) / 4;
  const hourSecond = (equation.second * DEG) / 4;
  // sin altitude = sin latitude sin dec + cos latitude cos dec cos H.
  const bound =
    Math.abs(Math.sin(latitudeDeg * DEG)) * (dec.first ** 2 + dec.second) +
    Math.abs(Math.cos(latitudeDeg * DEG)) *
      ((dec.first + hourFirst) ** 2 + dec.second + hourSecond);
  const hourError =
    ((equation.error +
      16 *
        Number.EPSILON *
        (1440 + equation.value + 4 * Math.abs(longitudeDeg))) *
      DEG) /
    4;
  const numericalError =
    dec.error *
      (Math.abs(Math.sin(latitudeDeg * DEG)) +
        Math.abs(Math.cos(latitudeDeg * DEG))) +
    hourError * Math.abs(Math.cos(latitudeDeg * DEG)) +
    256 * Number.EPSILON;
  // Extra outward margin for the positive floating-point bound arithmetic.
  return { curvature: bound * 1.01, numericalError: numericalError * 1.01 };
}

/** Uniform curvature majorant, also available independently for qualification. */
export function solarSineElevationCurvatureBound(
  latitudeDeg: number,
  start: Date,
  end: Date,
): number {
  return solarSineElevationMotionBounds(latitudeDeg, 0, start, end).curvature;
}

/**
 * Geometric solar zenith angle at a point and instant, degrees, from 0 (Sun
 * overhead) to 180.
 *
 * @param latitudeDeg geodetic latitude, degrees north
 * @param longitudeDeg longitude, degrees east
 */
export function geometricSolarZenithDeg(
  latitudeDeg: number,
  longitudeDeg: number,
  instant: Date,
): number {
  return localSolarAngles(latitudeDeg, longitudeDeg, instant).zenithDeg;
}

/** Geometric Sun-centre horizon: exactly on the horizon counts as night.
 * Sunrise/sunset event times use a different, refracted upper-limb contract. */
export const SOLAR_DAYLIGHT_ELEVATION_DEG = 0;

/** Conventional sunrise/sunset: solar upper limb plus average horizon refraction.
 * Apply to airless Sun-centre elevation for sunrise/sunset wording, never to
 * geometric DAY/NIGHT scoring or dimming. USNO: https://aa.usno.navy.mil/faq/RST_defs
 */
export const SOLAR_SUNRISE_SUNSET_ELEVATION_DEG = -0.833;

export interface InstantaneousSunPosition {
  /** Airless elevation of the Sun's centre above the observer's local horizon. */
  readonly elevationDeg: number;
  /** Compass bearing, clockwise from north, in [0, 360). */
  readonly azimuthDeg: number;
  readonly isDaytime: boolean;
}

/** Observer-local (topocentric to the model's 0.02° accuracy) Sun position.
 * As in geometricSolarZenithDeg, solar parallax (<0.003°) and refraction are
 * omitted. Keeping this same approximation preserves the qualified engine
 * thresholds; every instantaneous display uses that engine's horizon. */
export function instantaneousSunPosition(
  latitudeDeg: number,
  longitudeDeg: number,
  instant: Date,
): InstantaneousSunPosition {
  const { zenithDeg, lat, dec, hourAngle } = localSolarAngles(
    latitudeDeg,
    longitudeDeg,
    instant,
  );
  const elevationDeg = 90 - zenithDeg;
  const bearing =
    Math.atan2(
      Math.sin(hourAngle),
      Math.cos(hourAngle) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat),
    ) /
      DEG +
    180;
  return {
    elevationDeg,
    azimuthDeg: ((bearing % 360) + 360) % 360,
    isDaytime: elevationDeg > SOLAR_DAYLIGHT_ELEVATION_DEG,
  };
}

function localSolarAngles(
  latitudeDeg: number,
  longitudeDeg: number,
  instant: Date,
) {
  const { declinationDeg, equationOfTimeMinutes } = solarPosition(instant);
  const utcMinutes =
    (instant.getTime() -
      Date.UTC(
        instant.getUTCFullYear(),
        instant.getUTCMonth(),
        instant.getUTCDate(),
      )) /
    60_000;
  const trueSolarMinutes =
    (((utcMinutes + equationOfTimeMinutes + 4 * longitudeDeg) % 1440) + 1440) %
    1440;
  const hourAngle = (trueSolarMinutes / 4 - 180) * DEG;
  const lat = latitudeDeg * DEG;
  const dec = declinationDeg * DEG;
  const cosZenith =
    Math.sin(lat) * Math.sin(dec) +
    Math.cos(lat) * Math.cos(dec) * Math.cos(hourAngle);
  const zenithDeg = Math.acos(Math.min(1, Math.max(-1, cosZenith))) / DEG;
  return { zenithDeg, lat, dec, hourAngle };
}
