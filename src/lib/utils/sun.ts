/**
 * Sun Position Calculations
 *
 * Calculates the subsolar point (where the sun is directly overhead)
 * for a given date/time. Used for terminator and greyline visualization.
 * Uses the shared NOAA/Meeus instantaneous geometric solar model.
 */

import {
  instantaneousSunPosition,
  solarPosition,
} from "../propagation/geometry/solarPosition";

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Calculate the subsolar point (lat/lon where sun is directly overhead)
 * Apparent solar noon from the shared declination and equation of time.
 */
export function getSubsolarPoint(date: Date): { lat: number; lon: number } {
  const { declinationDeg, equationOfTimeMinutes } = solarPosition(date);
  const utcMinutes =
    (date.getTime() -
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())) /
    60_000;
  const longitude = 180 - (utcMinutes + equationOfTimeMinutes) / 4;
  return {
    lat: declinationDeg,
    lon: ((((longitude + 180) % 360) + 360) % 360) - 180,
  };
}

/**
 * Check if a point is in daylight at the given time
 */
export function isPointInDaylight(
  lat: number,
  lon: number,
  date: Date,
): boolean {
  return instantaneousSunPosition(lat, lon, date).isDaytime;
}

/**
 * Get the angular distance from subsolar point (0 = directly under sun, 90 = terminator)
 */
export function getSolarAngle(lat: number, lon: number, date: Date): number {
  const subsolar = getSubsolarPoint(date);
  return getAngularDistance(lat, lon, subsolar.lat, subsolar.lon);
}

/**
 * Calculate angular distance between two points on a sphere (degrees)
 */
function getAngularDistance(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const phi1 = lat1 * DEG_TO_RAD;
  const phi2 = lat2 * DEG_TO_RAD;
  const deltaLambda = (lon2 - lon1) * DEG_TO_RAD;

  const cosAngle =
    Math.sin(phi1) * Math.sin(phi2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.cos(deltaLambda);

  return Math.acos(Math.max(-1, Math.min(1, cosAngle))) * RAD_TO_DEG;
}

/**
 * Generate terminator points (the line where sun altitude = 0°)
 * Returns array of {lat, lon} points
 *
 * One point per longitude from the shared solar model, not a drawing path.
 * Near an equinox the terminator
 * runs almost north-south, so neighbouring points jump tens of degrees in
 * latitude and a straight chord between them cuts through the globe (#2132).
 * Draw with `getTerminatorRing` instead.
 */
export function getTerminatorPoints(
  date: Date,
  numPoints: number = 360,
): Array<{ lat: number; lon: number }> {
  const points: Array<{ lat: number; lon: number }> = [];

  const subsolar = getSubsolarPoint(date);
  const altitude = (lat: number, lon: number) =>
    90 - getAngularDistance(lat, lon, subsolar.lat, subsolar.lon);

  // Sample longitudes and find where sun altitude crosses 0
  for (let i = 0; i < numPoints; i++) {
    const lon = (i / numPoints) * 360 - 180;

    // Binary search to find latitude where sun altitude = 0
    let latLow = -90;
    let latHigh = 90;

    // Check if terminator crosses this longitude
    const altAtNorth = altitude(89, lon);
    const altAtSouth = altitude(-89, lon);

    // If both same sign, terminator doesn't cross at this longitude normally
    // But we still want to find the closest point to terminator
    if (altAtNorth * altAtSouth > 0) {
      // Both in daylight or both in night - find where altitude is closest to 0
      const altAtEquator = altitude(0, lon);
      if (Math.abs(altAtEquator) < Math.abs(altAtNorth)) {
        points.push({ lat: 0, lon });
      } else if (altAtNorth > 0) {
        points.push({ lat: 89, lon });
      } else {
        points.push({ lat: -89, lon });
      }
      continue;
    }

    // Binary search for terminator latitude
    for (let j = 0; j < 20; j++) {
      const latMid = (latLow + latHigh) / 2;
      const alt = altitude(latMid, lon);

      if (alt * altAtSouth > 0) {
        latLow = latMid;
      } else {
        latHigh = latMid;
      }
    }

    points.push({ lat: (latLow + latHigh) / 2, lon });
  }

  return points;
}

/**
 * The terminator as a great circle: `numPoints` points evenly spaced round
 * the circle 90° from the subsolar point. Even angular steps keep every chord
 * short at any season, which `getTerminatorPoints`' per-longitude sampling
 * cannot (#2132). Same sun as the globe's night shade (`getSubsolarPoint`).
 */
export function getTerminatorRing(
  date: Date,
  numPoints: number = 360,
): Array<{ lat: number; lon: number }> {
  const subsolar = getSubsolarPoint(date);
  const subsolarLat = subsolar.lat * DEG_TO_RAD;
  const subsolarLon = subsolar.lon * DEG_TO_RAD;

  // Two unit vectors perpendicular to the subsolar direction (standard
  // geographic axes): east, and north at the subsolar point.
  const ex = -Math.sin(subsolarLon);
  const ey = Math.cos(subsolarLon);
  const nnx = -Math.sin(subsolarLat) * Math.cos(subsolarLon);
  const nny = -Math.sin(subsolarLat) * Math.sin(subsolarLon);
  const nnz = Math.cos(subsolarLat);

  const points: Array<{ lat: number; lon: number }> = [];
  for (let i = 0; i < numPoints; i++) {
    const theta = (i / numPoints) * 2 * Math.PI;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    // 90° from the subsolar point, so no subsolar component.
    const px = nnx * cosT + ex * sinT;
    const py = nny * cosT + ey * sinT;
    const pz = nnz * cosT;
    const lat = Math.asin(Math.max(-1, Math.min(1, pz))) * RAD_TO_DEG;
    const lon = Math.atan2(py, px) * RAD_TO_DEG;
    points.push({ lat, lon });
  }
  return points;
}
