import type {
  SolarAnimationProduct,
  SolarAnimationProductId,
  SolarArchiveDirectory,
  SolarLascoSource,
} from "../../../src/lib/solar/mediaProducts";
import { parseCompactTimestamp } from "./solarImageArchive";

/**
 * A day's listing of one channel's files is about 15 kB, and a SWPC LASCO
 * manifest about 6 kB. A listing that ignored the file filter would be about
 * 1 MB, so it fails instead.
 */
const INDEX_MAX_BYTES = 64_000;
/** Clock skew allowed before a listed frame counts as observed in the future. */
const MAX_FUTURE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

type FrameSource = SolarArchiveDirectory | SolarLascoSource;
type SwpcManifest = Extract<SolarLascoSource, { kind: "swpc-animation" }>;
type DatedDirectory = Extract<
  FrameSource,
  { kind: "gsfc-browse" | "soho-lasco" }
>;

/** GSFC names frames to the second; SOHO and SWPC name LASCO frames to the minute. */
const STAMP: Record<FrameSource["kind"], RegExp> = {
  "gsfc-browse": /^\d{8}_\d{6}$/,
  "soho-lasco": /^\d{8}_\d{4}$/,
  "swpc-animation": /^\d{8}_\d{4}$/,
};

/**
 * The UTC observation time a frame name states, or null unless the name is
 * exactly `<stamp>_<file>` for this source with a real time in its stamp.
 */
function frameTime(source: FrameSource, name: string): number | null {
  const suffix = `_${source.file}`;
  if (!name.endsWith(suffix)) return null;
  const stamp = name.slice(0, -suffix.length);
  if (!STAMP[source.kind].test(stamp)) return null;
  return parseCompactTimestamp(stamp.length === 13 ? `${stamp}00` : stamp);
}

/** The directory holding one UTC day's frames, and that day as `YYYYMMDD`. */
function dayDirectory(
  directory: DatedDirectory,
  dayMs: number,
): { url: string; day: string } {
  const iso = new Date(dayMs).toISOString();
  const [year, month, date] = [
    iso.slice(0, 4),
    iso.slice(5, 7),
    iso.slice(8, 10),
  ];
  const day = `${year}${month}${date}`;
  return directory.kind === "gsfc-browse"
    ? { url: `${directory.baseUrl}${year}/${month}/${date}/`, day }
    : { url: `${directory.baseUrl}${year}/${directory.camera}/${day}/`, day };
}

interface ListedFrame {
  name: string;
  url: string;
  observedMs: number;
}

type IndexFailure = {
  ok: false;
  outcome:
    | "listing-http-error"
    | "listing-wrong-content-type"
    | "listing-too-large"
    | "listing-malformed"
    | "listing-empty";
  message: string;
  upstreamStatus?: number;
  contentType?: string;
};

/** Reads one listing or manifest within its budget. A 404 is `missing`. */
async function readIndex(
  url: string,
  accept: "text/html" | "application/json",
  signal: AbortSignal,
  userAgent: string,
): Promise<
  { ok: true; body: string } | { ok: true; missing: true } | IndexFailure
> {
  const response = await fetch(url, {
    signal,
    headers: { Accept: accept, "User-Agent": userAgent },
  });
  if (response.status === 404) return { ok: true, missing: true };
  if (!response.ok) {
    return {
      ok: false,
      outcome: "listing-http-error",
      message: `Image archive returned HTTP ${response.status}`,
      upstreamStatus: response.status,
    };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith(accept)) {
    return {
      ok: false,
      outcome: "listing-wrong-content-type",
      message: `Image archive returned ${contentType || "an unknown media type"}`,
      contentType: contentType || "unknown",
    };
  }
  const tooLarge: IndexFailure = {
    ok: false,
    outcome: "listing-too-large",
    message: "Image archive listing exceeds its budget",
  };
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > INDEX_MAX_BYTES)
    return tooLarge;
  const body = await response.text();
  return body.length > INDEX_MAX_BYTES ? tooLarge : { ok: true, body };
}

/**
 * One UTC day's frames from an Apache listing, or null when the day's
 * directory does not exist (404). Only links named `<day>_<time>_<file>`
 * count, where `<day>` is the directory's own date; a name that is not a
 * real time, or is in the future, is skipped.
 */
async function readDay(
  directory: DatedDirectory,
  dayMs: number,
  nowMs: number,
  signal: AbortSignal,
  userAgent: string,
): Promise<{ ok: true; frames: ListedFrame[] | null } | IndexFailure> {
  const day = dayDirectory(directory, dayMs);
  const index = await readIndex(
    `${day.url}?C=N;O=D;P=*_${directory.file}`,
    "text/html",
    signal,
    userAgent,
  );
  if (!index.ok) return index;
  if ("missing" in index) return { ok: true, frames: null };
  const frames: ListedFrame[] = [];
  for (const [, name] of index.body.matchAll(/href="([^"/?]+)"/g)) {
    if (!name.startsWith(`${day.day}_`)) continue;
    const observedMs = frameTime(directory, name);
    if (observedMs === null || observedMs > nowMs + MAX_FUTURE_MS) continue;
    frames.push({ name, url: `${day.url}${name}`, observedMs });
  }
  return { ok: true, frames };
}

/**
 * The frames a SWPC animation manifest (a JSON array of `{ url }`) lists,
 * dated by their file names. Entries without a frame name of this source,
 * or in the future, are skipped.
 */
async function readSwpcManifest(
  source: SwpcManifest,
  nowMs: number,
  signal: AbortSignal,
  userAgent: string,
): Promise<{ ok: true; frames: ListedFrame[] } | IndexFailure> {
  const index = await readIndex(
    source.manifestUrl,
    "application/json",
    signal,
    userAgent,
  );
  if (!index.ok) return index;
  if ("missing" in index) {
    return {
      ok: false,
      outcome: "listing-http-error",
      message: "Image archive returned HTTP 404",
      upstreamStatus: 404,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(index.body);
  } catch {
    return {
      ok: false,
      outcome: "listing-malformed",
      message: "Image archive manifest is not valid JSON",
    };
  }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      outcome: "listing-malformed",
      message: "Image archive manifest is not an array",
    };
  }
  const frames: ListedFrame[] = [];
  for (const entry of raw) {
    const url = (entry as { url?: unknown } | null)?.url;
    if (typeof url !== "string") continue;
    const name = url.slice(url.lastIndexOf("/") + 1);
    const observedMs = frameTime(source, name);
    if (observedMs === null || observedMs > nowMs + MAX_FUTURE_MS) continue;
    frames.push({ name, url: `${source.frameBaseUrl}${name}`, observedMs });
  }
  return { ok: true, frames };
}

function newest(frames: readonly ListedFrame[] | null): ListedFrame | null {
  let best: ListedFrame | null = null;
  for (const frame of frames ?? []) {
    if (best === null || frame.observedMs > best.observedMs) best = frame;
  }
  return best;
}

/**
 * Finds a LASCO camera's newest frame and its observation time from the
 * file name. SOHO's archive is read today's UTC directory first, then
 * yesterday's, which holds the newest frame until today's first one lands; a
 * day that is missing (404) or lists no frame moves on to the previous day.
 * A SWPC manifest is read once. Any other failure ends the search. Never
 * rejects except when `signal` aborts or the network fails.
 */
export async function findNewestLascoFrame(
  source: SolarLascoSource,
  signal: AbortSignal,
  userAgent: string,
): Promise<{ ok: true; url: string; observedMs: number } | IndexFailure> {
  const nowMs = Date.now();
  if (source.kind === "swpc-animation") {
    const manifest = await readSwpcManifest(source, nowMs, signal, userAgent);
    if (!manifest.ok) return manifest;
    const frame = newest(manifest.frames);
    return frame
      ? { ok: true, url: frame.url, observedMs: frame.observedMs }
      : {
          ok: false,
          outcome: "listing-empty",
          message: "Image archive manifest lists no frame",
        };
  }
  for (const dayMs of [nowMs, nowMs - DAY_MS]) {
    const day = await readDay(source, dayMs, nowMs, signal, userAgent);
    if (!day.ok) return day;
    const frame = newest(day.frames);
    if (frame)
      return { ok: true, url: frame.url, observedMs: frame.observedMs };
  }
  return {
    ok: false,
    outcome: "listing-empty",
    message: "Image archive lists no frame since yesterday",
  };
}

/**
 * How far back the frame route serves listed frames. A playback lists at
 * most a day, so two days covers any list a client still holds, and an old
 * name cannot turn the route into a proxy for the whole archive.
 */
const FRAME_MAX_AGE_MS = 2 * DAY_MS;

/**
 * The observation time of a frame the frame route may fetch, or null unless
 * the client-supplied `name` is exactly a frame name of this source (its
 * channel or camera, and size), observed in the last two days and not in
 * the future.
 */
function servableFrameTime(source: FrameSource, name: string): number | null {
  const observedMs = frameTime(source, name);
  const nowMs = Date.now();
  return observedMs === null ||
    observedMs < nowMs - FRAME_MAX_AGE_MS ||
    observedMs > nowMs + MAX_FUTURE_MS
    ? null
    : observedMs;
}

/**
 * The upstream URL of one archived frame, or null when `name` is not a
 * recent frame of this archive. The day directory comes from the name's own
 * date.
 */
export function archivedFrameUrl(
  directory: SolarArchiveDirectory,
  name: string,
): string | null {
  const observedMs = servableFrameTime(directory, name);
  return observedMs === null
    ? null
    : `${dayDirectory(directory, observedMs).url}${name}`;
}

/** The upstream URL of one SWPC manifest frame, or null when `name` is not a recent frame of this camera. */
export function namedFrameUrl(
  source: SwpcManifest,
  name: string,
): string | null {
  return servableFrameTime(source, name) === null
    ? null
    : `${source.frameBaseUrl}${name}`;
}

export interface AnimationFrame {
  url: string;
  time_tag: string;
}

/** A playback's frames, oldest first and at most `maxFrames` (the newest kept), as frame-route URLs. */
function playbackFrames(
  productId: SolarAnimationProductId,
  listed: ListedFrame[],
  maxFrames: number,
): AnimationFrame[] {
  return listed
    .sort((left, right) => left.observedMs - right.observedMs)
    .slice(-maxFrames)
    .map((frame) => ({
      url: `/api/solar/frame?product=${encodeURIComponent(productId)}&file=${encodeURIComponent(frame.name)}`,
      time_tag: new Date(frame.observedMs).toISOString(),
    }));
}

/** SWPC's LASCO manifests list the last 24 h of frames. */
const NAMED_MANIFEST_WINDOW_MS = DAY_MS;

/**
 * The frames a SWPC manifest names that were observed in the last 24 h,
 * oldest first and at most `maxFrames` (the newest kept). A row counts only
 * when its name is exactly `<YYYYMMDD_HHMM>_<file>` of this camera with a
 * real time, at most 5 minutes in the future; any other row is skipped. A
 * manifest that fails, or names no frame in the window, throws an `Error`
 * whose message says why, so the loop is unavailable rather than empty.
 */
export async function listNamedAnimationFrames(
  productId: SolarAnimationProductId,
  product: Extract<SolarAnimationProduct, { named: unknown }>,
  signal: AbortSignal,
  userAgent: string,
): Promise<AnimationFrame[]> {
  const nowMs = Date.now();
  const manifest = await readSwpcManifest(
    product.named,
    nowMs,
    signal,
    userAgent,
  );
  if (!manifest.ok) throw new Error(manifest.message);
  const sinceMs = nowMs - NAMED_MANIFEST_WINDOW_MS;
  const listed = manifest.frames.filter((frame) => frame.observedMs >= sinceMs);
  if (listed.length === 0)
    throw new Error(
      "Image archive manifest lists no frame in the playback window",
    );
  return playbackFrames(productId, listed, product.maxFrames);
}

/**
 * The frames of a dated archive observed in the last `windowSeconds`, oldest
 * first and at most `maxFrames` (the newest kept): today's UTC listing and,
 * when the window starts before 00:00 UTC, yesterday's. A listing that fails
 * fails the whole loop, so it never silently covers only part of the window,
 * and a window with no frame is an error rather than an empty loop. Throws
 * an `Error` whose message says why.
 */
export async function listArchiveAnimationFrames(
  productId: SolarAnimationProductId,
  product: Extract<SolarAnimationProduct, { archive: unknown }>,
  signal: AbortSignal,
  userAgent: string,
): Promise<AnimationFrame[]> {
  const nowMs = Date.now();
  const sinceMs = nowMs - product.windowSeconds * 1_000;
  const firstDayMs = Math.floor(sinceMs / DAY_MS) * DAY_MS;
  const listed: ListedFrame[] = [];
  for (let dayMs = nowMs; dayMs >= firstDayMs; dayMs -= DAY_MS) {
    const day = await readDay(product.archive, dayMs, nowMs, signal, userAgent);
    if (!day.ok) throw new Error(day.message);
    listed.push(
      ...(day.frames ?? []).filter((frame) => frame.observedMs >= sinceMs),
    );
  }
  if (listed.length === 0)
    throw new Error("Image archive lists no frame in the playback window");
  return playbackFrames(productId, listed, product.maxFrames);
}
