import type {
  SolarArchiveDirectory,
  SolarFrameManifest,
} from "../../../src/lib/solar/mediaProducts";
import {
  SOLAR_IMAGE_SIZES,
  type SolarImageFrame,
  type SolarImageSize,
} from "../../../src/lib/solar/solarImageFrames";

/** Where an upstream finds its newest frame: a dated archive or a frame manifest. */
export type SolarFrameSource = SolarArchiveDirectory | SolarFrameManifest;

/**
 * A day's listing of one channel's 1024 px files is about 15 kB. A listing
 * that ignored the file filter would be about 1 MB, so it fails instead.
 */
const LISTING_MAX_BYTES = 64_000;
/** SWPC's 24 h SUVI manifest was 41 kB (357 frames) on 1 Oct 2026. */
const MANIFEST_MAX_BYTES = 128_000;
/** Clock skew allowed before a listed frame counts as observed in the future. */
const MAX_FUTURE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** `YYYYMMDD_HHMMSS` as a UTC-labelled instant; null unless every field is in range. */
export function parseCompactTimestamp(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const date = new Date(ms);
  const roundTrips =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second;
  return roundTrips ? ms : null;
}

export type ArchivedFrame =
  | { ok: true; url: string; observedMs: number; frame: SolarImageFrame }
  | {
      ok: false;
      outcome:
        | "listing-http-error"
        | "listing-wrong-content-type"
        | "listing-too-large"
        | "listing-empty"
        | "manifest-http-error"
        | "manifest-wrong-content-type"
        | "manifest-too-large"
        | "manifest-malformed"
        | "manifest-empty";
      message: string;
      upstreamStatus?: number;
      contentType?: string;
    };

/** `<size>_<channel>.jpg`: a GSFC file name whose size can be swapped. */
const SIZED_ARCHIVE_FILE = /^\d+_(.+)$/;

/** The sizes a GSFC frame is served at; none when its file name carries no size. */
function archiveSizes(
  directory: SolarArchiveDirectory,
): readonly SolarImageSize[] {
  return SIZED_ARCHIVE_FILE.test(directory.file) ? SOLAR_IMAGE_SIZES : [];
}

/** `YYYY/MM/DD/` of a UTC instant, as GSFC names its day directories. */
function dayPath(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 4)}/${iso.slice(5, 7)}/${iso.slice(8, 10)}/`;
}

/**
 * `or_suvi-l2-ci<channel>_g<NN>_s<start>Z_e<end>Z_v<version>.png`. The start
 * stamp is the time burned into the composite's caption.
 */
const SUVI_FILE =
  /^or_suvi-l2-ci(\d{3})_g\d{2}_s(\d{8})T(\d{6})Z_e(\d{8})T(\d{6})Z_v\d+-\d+-\d+\.png$/;
/** A composite spans about 4 minutes of exposures; a longer span is not one SWPC writes. */
const SUVI_MAX_SPAN_MS = 60 * 60_000;

/**
 * The observation time a SUVI file name gives, or null unless it is one of
 * this channel's composites with real start and end times, the end after
 * the start.
 */
function suviObservedMs(
  manifest: SolarFrameManifest,
  file: string,
): number | null {
  const match = SUVI_FILE.exec(file);
  if (!match || match[1] !== manifest.channel) return null;
  const startMs = parseCompactTimestamp(`${match[2]}_${match[3]}`);
  const endMs = parseCompactTimestamp(`${match[4]}_${match[5]}`);
  if (startMs === null || endMs === null) return null;
  return endMs > startMs && endMs - startMs <= SUVI_MAX_SPAN_MS
    ? startMs
    : null;
}

/**
 * The file a frame name refers to, at `size` (null: the upstream's own
 * file), and its observation time. Null when the name is not a frame this
 * source publishes, or the source does not publish that size. Only the
 * shape is checked; the caller bounds the time.
 */
export function namedFrame(
  source: SolarFrameSource,
  frameId: string,
  size: SolarImageSize | null,
): { url: string; observedMs: number } | null {
  if (source.kind === "swpc-suvi") {
    if (size !== null) return null;
    const observedMs = suviObservedMs(source, frameId);
    return observedMs === null
      ? null
      : { url: `${source.frameBaseUrl}${frameId}`, observedMs };
  }
  const observedMs = parseCompactTimestamp(frameId);
  if (observedMs === null) return null;
  let file = source.file;
  if (size !== null) {
    const match = SIZED_ARCHIVE_FILE.exec(source.file);
    if (!match) return null;
    file = `${size}_${match[1]}`;
  }
  return {
    url: `${source.baseUrl}${dayPath(observedMs)}${frameId}_${file}`,
    observedMs,
  };
}

/**
 * The frames an Apache listing names for one UTC day. Only links named
 * `<day>_HHMMSS_<file>` count, where `<day>` is the directory's own date; a
 * name that is not a real time is skipped. In the listing's order.
 */
function* listedFrames(
  body: string,
  day: string,
  file: string,
): Generator<{ stamp: string; observedMs: number }> {
  for (const match of body.matchAll(/href="(\d{8}_\d{6})_([^"/?]+)"/g)) {
    const [, stamp, suffix] = match;
    if (suffix !== file || !stamp.startsWith(day)) continue;
    const observedMs = parseCompactTimestamp(stamp);
    if (observedMs !== null) yield { stamp, observedMs };
  }
}

/**
 * The newest frame an Apache listing names for one UTC day, or null. A
 * frame in the future is skipped. The newest is picked by time, so the
 * listing's sort order does not matter.
 */
function newestListedFrame(
  body: string,
  day: string,
  file: string,
  nowMs: number,
): { stamp: string; observedMs: number } | null {
  let newest: { stamp: string; observedMs: number } | null = null;
  for (const listed of listedFrames(body, day, file)) {
    if (listed.observedMs > nowMs + MAX_FUTURE_MS) continue;
    if (newest === null || listed.observedMs > newest.observedMs) {
      newest = listed;
    }
  }
  return newest;
}

type ArchiveFailure = Extract<ArchivedFrame, { ok: false }>;

/**
 * One UTC day's listing of a dated archive: its body, or null when the
 * day's directory is missing (404). Any other failure is returned as one.
 * Never rejects except when `signal` aborts or the network fails.
 */
async function readDayListing(
  directory: SolarArchiveDirectory,
  dayMs: number,
  signal: AbortSignal,
  userAgent: string,
): Promise<
  | { ok: true; path: string; directoryUrl: string; body: string | null }
  | ArchiveFailure
> {
  const path = dayPath(dayMs);
  const directoryUrl = `${directory.baseUrl}${path}`;
  const response = await fetch(
    `${directoryUrl}?C=N;O=D;P=*_${directory.file}`,
    {
      signal,
      headers: { Accept: "text/html", "User-Agent": userAgent },
    },
  );
  if (response.status === 404) {
    return { ok: true, path, directoryUrl, body: null };
  }
  if (!response.ok) {
    return {
      ok: false,
      outcome: "listing-http-error",
      message: `Image archive returned HTTP ${response.status}`,
      upstreamStatus: response.status,
    };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("text/html")) {
    return {
      ok: false,
      outcome: "listing-wrong-content-type",
      message: `Image archive returned ${contentType || "an unknown media type"}`,
      contentType: contentType || "unknown",
    };
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > LISTING_MAX_BYTES) {
    return {
      ok: false,
      outcome: "listing-too-large",
      message: "Image archive listing exceeds its budget",
    };
  }
  const body = await response.text();
  if (body.length > LISTING_MAX_BYTES) {
    return {
      ok: false,
      outcome: "listing-too-large",
      message: "Image archive listing exceeds its budget",
    };
  }
  return { ok: true, path, directoryUrl, body };
}

/** The frame a listed stamp names in a dated archive. */
function archivedFrame(
  directory: SolarArchiveDirectory,
  directoryUrl: string,
  listed: { stamp: string; observedMs: number },
): ArchivedFrame {
  return {
    ok: true,
    url: `${directoryUrl}${listed.stamp}_${directory.file}`,
    observedMs: listed.observedMs,
    frame: { id: listed.stamp, sizes: archiveSizes(directory) },
  };
}

/**
 * Finds the newest frame in a dated archive: today's UTC directory first,
 * then yesterday's, which holds the newest frame until today's first one
 * lands. A day whose directory is missing (404) or lists no frame moves on
 * to the previous day; any other failure ends the search. Never rejects
 * except when `signal` aborts or the network fails.
 */
async function findNewestArchivedFrame(
  directory: SolarArchiveDirectory,
  signal: AbortSignal,
  userAgent: string,
): Promise<ArchivedFrame> {
  const nowMs = Date.now();
  for (const dayMs of [nowMs, nowMs - DAY_MS]) {
    const day = await readDayListing(directory, dayMs, signal, userAgent);
    if (!day.ok) return day;
    if (day.body === null) continue;
    const newest = newestListedFrame(
      day.body,
      day.path.replace(/\//g, ""),
      directory.file,
      nowMs,
    );
    if (newest !== null) {
      return archivedFrame(directory, day.directoryUrl, newest);
    }
  }
  return {
    ok: false,
    outcome: "listing-empty",
    message: "Image archive lists no frame since yesterday",
  };
}

/**
 * Finds the frame of a dated archive observed closest to `targetMs`, at
 * most `maxGapMs` away. The target's own UTC day is read first; the day
 * beside it, across the nearer midnight, only when a frame there could be
 * closer than the best one found (`maxGapMs` must be under 12 h, so the
 * farther midnight never matters). A missing day (404) lists nothing; any
 * other failure ends the search. Never rejects except when `signal` aborts
 * or the network fails.
 */
export async function findClosestArchivedFrame(
  directory: SolarArchiveDirectory,
  targetMs: number,
  maxGapMs: number,
  signal: AbortSignal,
  userAgent: string,
): Promise<ArchivedFrame> {
  const dayStartMs = Math.floor(targetMs / DAY_MS) * DAY_MS;
  const toStartMs = targetMs - dayStartMs;
  const toEndMs = dayStartMs + DAY_MS - targetMs;
  const besideMs =
    toStartMs <= toEndMs ? dayStartMs - DAY_MS : dayStartMs + DAY_MS;
  let best: { stamp: string; observedMs: number; directoryUrl: string } | null =
    null;
  const gap = (ms: number) => Math.abs(ms - targetMs);
  for (const dayMs of [dayStartMs, besideMs]) {
    if (
      dayMs === besideMs &&
      best !== null &&
      gap(best.observedMs) <= Math.min(toStartMs, toEndMs)
    ) {
      break;
    }
    const day = await readDayListing(directory, dayMs, signal, userAgent);
    if (!day.ok) return day;
    if (day.body === null) continue;
    for (const listed of listedFrames(
      day.body,
      day.path.replace(/\//g, ""),
      directory.file,
    )) {
      if (best === null || gap(listed.observedMs) < gap(best.observedMs)) {
        best = { ...listed, directoryUrl: day.directoryUrl };
      }
    }
  }
  if (best === null || gap(best.observedMs) > maxGapMs) {
    return {
      ok: false,
      outcome: "listing-empty",
      message: "Image archive lists no frame near that time",
    };
  }
  return archivedFrame(directory, best.directoryUrl, best);
}

/**
 * Finds the newest frame a SWPC SUVI manifest names. Only entries whose file
 * name is one of this channel's composites count; a name in the future is
 * skipped, and the newest is picked by time, so the manifest's order does
 * not matter. The frame is fetched from `frameBaseUrl`, never from a path
 * the manifest supplies. Never rejects except when `signal` aborts or the
 * network fails.
 */
async function findNewestManifestFrame(
  manifest: SolarFrameManifest,
  signal: AbortSignal,
  userAgent: string,
): Promise<ArchivedFrame> {
  const response = await fetch(manifest.manifestUrl, {
    signal,
    headers: { Accept: "application/json", "User-Agent": userAgent },
  });
  if (!response.ok) {
    return {
      ok: false,
      outcome: "manifest-http-error",
      message: `Frame manifest returned HTTP ${response.status}`,
      upstreamStatus: response.status,
    };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("json")) {
    return {
      ok: false,
      outcome: "manifest-wrong-content-type",
      message: `Frame manifest returned ${contentType || "an unknown media type"}`,
      contentType: contentType || "unknown",
    };
  }
  const contentLength = Number(response.headers.get("content-length"));
  const tooLarge = {
    ok: false,
    outcome: "manifest-too-large",
    message: "Frame manifest exceeds its budget",
  } as const;
  if (Number.isFinite(contentLength) && contentLength > MANIFEST_MAX_BYTES)
    return tooLarge;
  const body = await response.text();
  if (body.length > MANIFEST_MAX_BYTES) return tooLarge;
  let entries: unknown;
  try {
    entries = JSON.parse(body);
  } catch {
    entries = null;
  }
  if (!Array.isArray(entries)) {
    return {
      ok: false,
      outcome: "manifest-malformed",
      message: "Frame manifest is not a list",
    };
  }
  const nowMs = Date.now();
  let newest: { file: string; observedMs: number } | null = null;
  for (const entry of entries) {
    const url = (entry as { url?: unknown } | null)?.url;
    if (typeof url !== "string") continue;
    const file = url.slice(url.lastIndexOf("/") + 1);
    const observedMs = suviObservedMs(manifest, file);
    if (observedMs === null || observedMs > nowMs + MAX_FUTURE_MS) continue;
    if (newest === null || observedMs > newest.observedMs)
      newest = { file, observedMs };
  }
  if (newest === null) {
    return {
      ok: false,
      outcome: "manifest-empty",
      message: "Frame manifest lists no frame",
    };
  }
  return {
    ok: true,
    url: `${manifest.frameBaseUrl}${newest.file}`,
    observedMs: newest.observedMs,
    frame: { id: newest.file, sizes: [] },
  };
}

/** The newest frame a source names; see the two readers above. */
export function findNewestFrame(
  source: SolarFrameSource,
  signal: AbortSignal,
  userAgent: string,
): Promise<ArchivedFrame> {
  return source.kind === "swpc-suvi"
    ? findNewestManifestFrame(source, signal, userAgent)
    : findNewestArchivedFrame(source, signal, userAgent);
}
