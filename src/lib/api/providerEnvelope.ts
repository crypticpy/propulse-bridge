/** Provider success envelopes shared by the edge and browser boundaries.
 * A parseable JSON body alone is not an answered feed (#1963).
 */
export function providerRecord(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasErrorValue(value: unknown): boolean {
  if (value == null || value === false || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export function providerHasError(value: unknown): boolean {
  if (!providerRecord(value)) return false;
  const status = value.ResponseStatus;
  return (
    [value.error, value.Error, value.errors, value.Errors].some(
      hasErrorValue,
    ) ||
    value.available === false ||
    value.result === "fail" ||
    value.result === "error" ||
    value.status === "error" ||
    value.status === "failed" ||
    (status != null &&
      (!providerRecord(status) ||
        [status.ErrorCode, status.Message, status.Errors].some(hasErrorValue)))
  );
}

export function providerNumber(value: unknown): boolean {
  return (
    (typeof value === "number" ||
      (typeof value === "string" && value.trim() !== "")) &&
    Number.isFinite(Number(value))
  );
}

/** Optional fields may be absent/null, but present values must follow the
 * scalar contract; consumer defaults must never receive objects or NaNs. */
export function providerOptionalText(value: unknown): boolean {
  return value == null || typeof value === "string";
}
export function providerOptionalNumber(value: unknown): boolean {
  return value == null || providerNumber(value);
}
export function providerPosition(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    value.every((cell) => typeof cell === "number" && Number.isFinite(cell)) &&
    Math.abs(value[0]) <= 180 &&
    Math.abs(value[1]) <= 90
  );
}

/** NWS GeoJSON geometry follows its OpenAPI schema and RFC 7946.
 * Null and empty coordinate arrays are legitimate no-geometry answers.
 * https://api.weather.gov/openapi.json
 * https://datatracker.ietf.org/doc/html/rfc7946#section-3.1 */
export function providerGeometry(value: unknown): boolean {
  if (value === null) return true;
  if (!providerRecord(value) || providerHasError(value)) return false;
  const coordinates = value.coordinates;
  const line = (v: unknown) =>
    Array.isArray(v) && v.length >= 2 && v.every(providerPosition);
  const ring = (v: unknown) =>
    Array.isArray(v) &&
    v.length >= 4 &&
    v.every(providerPosition) &&
    v[0].length === v[v.length - 1].length &&
    v[0].every(
      (cell: number, index: number) => cell === v[v.length - 1][index],
    );
  const polygon = (v: unknown) => Array.isArray(v) && v.every(ring);
  if (value.type === "GeometryCollection")
    return (
      Array.isArray(value.geometries) &&
      value.geometries.every(providerGeometry)
    );
  if (!Array.isArray(coordinates)) return false;
  // RFC 7946 allows an empty coordinates array to stand for null geometry.
  if (coordinates.length === 0)
    return [
      "Point",
      "MultiPoint",
      "LineString",
      "MultiLineString",
      "Polygon",
      "MultiPolygon",
    ].includes(String(value.type));
  switch (value.type) {
    case "Point":
      return providerPosition(coordinates);
    case "MultiPoint":
      return coordinates.every(providerPosition);
    case "LineString":
      return line(coordinates);
    case "MultiLineString":
      return coordinates.every(line);
    case "Polygon":
      return polygon(coordinates);
    case "MultiPolygon":
      return coordinates.every(polygon);
    default:
      return false;
  }
}

/** ERDDAP may successfully answer with no rows or with null SST cells. */
export function isErddapSstEnvelope(value: unknown): boolean {
  if (
    !providerRecord(value) ||
    providerHasError(value) ||
    !providerRecord(value.table)
  )
    return false;
  const { columnNames, rows } = value.table;
  if (
    !Array.isArray(columnNames) ||
    !columnNames.every((name) => typeof name === "string") ||
    new Set(columnNames).size !== columnNames.length ||
    !Array.isArray(rows)
  )
    return false;
  const lat = columnNames.indexOf("latitude"),
    lon = columnNames.indexOf("longitude"),
    sst = columnNames.indexOf("sst");
  if (lat < 0 || lon < 0 || sst < 0) return false;
  return rows.every(
    (row) =>
      Array.isArray(row) &&
      row.length === columnNames.length &&
      providerNumber(row[lat]) &&
      Math.abs(Number(row[lat])) <= 90 &&
      providerNumber(row[lon]) &&
      Number(row[lon]) >= -180 &&
      Number(row[lon]) <= 360 &&
      (row[sst] === null || providerNumber(row[sst])),
  );
}

export interface WinlinkGateway {
  callsign: string;
  frequency: string;
  mode: string;
  lat: number;
  lon: number;
  lastSeen: string;
}

/** Channels/ResponseStatus is Winlink's provider contract. Keep the older
 * array/gateways forms accepted by the browser, but never hide an error or
 * malformed channel by reducing it to an empty list.
 */
export function normalizeWinlinkGateways(data: unknown): WinlinkGateway[] {
  if (providerHasError(data))
    throw new Error("Winlink provider reported an error");
  const items: unknown = Array.isArray(data)
    ? data
    : providerRecord(data)
      ? "Channels" in data
        ? data.Channels
        : data.gateways
      : null;
  if (!Array.isArray(items))
    throw new Error("Winlink channel envelope is invalid");
  const gateways = items.map((entry: unknown): WinlinkGateway => {
    if (!providerRecord(entry)) throw new Error("Winlink channel is invalid");
    const callsign = entry.Callsign ?? entry.callsign;
    const frequency = entry.Frequency ?? entry.frequency;
    const mode = entry.Mode ?? entry.mode;
    const lat = entry.Latitude ?? entry.lat;
    const lon = entry.Longitude ?? entry.lon;
    if (
      typeof callsign !== "string" ||
      !callsign.trim() ||
      !providerNumber(frequency) ||
      typeof mode !== "string" ||
      !providerNumber(lat) ||
      Math.abs(Number(lat)) > 90 ||
      !providerNumber(lon) ||
      Math.abs(Number(lon)) > 180
    )
      throw new Error("Winlink channel is invalid");
    return {
      callsign,
      frequency: String(frequency),
      mode,
      lat: Number(lat),
      lon: Number(lon),
      lastSeen: String(entry.LastSeen ?? entry.lastSeen ?? ""),
    };
  });
  return gateways;
}

/** Keep an HTTP-200 parse failure's actual upstream status in the refusal. */
class ProviderEnvelopeError extends Error {
  constructor(readonly upstreamStatus: number) {
    super("Provider body is unreadable");
  }
}
export function providerErrorStatus(error: unknown): number | null {
  return error instanceof ProviderEnvelopeError ? error.upstreamStatus : null;
}
export function parseProviderJson(text: string, status: number): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderEnvelopeError(status);
  }
}
export async function readProviderJson(response: Response): Promise<unknown> {
  return parseProviderJson(await response.text(), response.status);
}
