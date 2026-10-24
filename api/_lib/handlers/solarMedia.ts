import { applyRateLimit } from "../rateLimit";
import { isErrorNamed } from "../runtimeError";
import {
  isSolarAnimationProduct,
  isSolarArchiveOnlyProduct,
  isSolarImageProduct,
  SOLAR_ANIMATION_PRODUCTS,
  SOLAR_ARCHIVE_ONLY_PRODUCTS,
  SOLAR_IMAGE_PRODUCTS,
  type SolarArchiveOnlyProductId,
  type SolarImageProduct,
  type SolarImageProductId,
  type SolarImageUpstream,
  type SolarObservedAtSource,
} from "../../../src/lib/solar/mediaProducts";
import { normalizeTimeSeries } from "../../../src/lib/solar/normalization";
import {
  isSolarImageSize,
  pinnableFrameSource,
  type SolarImageFrame,
  type SolarImageSize,
} from "../../../src/lib/solar/solarImageFrames";
import { findNewestFrame, namedFrame, parseCompactTimestamp } from "./solarImageArchive";
import {
  archivedFrameUrl,
  findNewestLascoFrame,
  listArchiveAnimationFrames,
  listNamedAnimationFrames,
  namedFrameUrl,
  type AnimationFrame,
} from "./solarWatchFrames";
import { isSolarMediaArchiveConfigured, readArchivedSolarFrame } from "../solarMediaArchive";

// ─── Animation ──────────────────────────────────────────────────────────────

interface RawFrame { url?: unknown; time_tag?: unknown }
const MANIFEST_MAX_BYTES = 512_000;
const ANIMATION_USER_AGENT = "Propulse/2.0 (Solar Animation)";

function animationResponse(
  productId: string,
  frames: AnimationFrame[],
  startedAt: number,
  upstreamBytes: number | null,
): Response {
  const body = JSON.stringify({ product: productId, frames });
  console.info(JSON.stringify({
    event: "solar_media_fetch",
    kind: "animation-manifest",
    productId,
    outcome: "success",
    durationMs: Date.now() - startedAt,
    upstreamBytes,
    responseBytes: new TextEncoder().encode(body).byteLength,
    frameCount: frames.length,
  }));
  return new Response(body, {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, s-maxage=300, stale-while-revalidate=300, stale-if-error=3600",
    },
  });
}

export async function handleSolarAnimation(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, OPTIONS" } });
  const limited = applyRateLimit(request, "solar/animation", 60, 60);
  if (limited) return limited;
  const productId = new URL(request.url).searchParams.get("product") ?? "";
  if (!isSolarAnimationProduct(productId)) {
    return new Response(JSON.stringify({ error: "Unknown animation product" }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const product = SOLAR_ANIMATION_PRODUCTS[productId];
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    if ("archive" in product) {
      const frames = await listArchiveAnimationFrames(productId, product, controller.signal, ANIMATION_USER_AGENT);
      return animationResponse(productId, frames, startedAt, null);
    }
    if ("named" in product) {
      const frames = await listNamedAnimationFrames(productId, product, controller.signal, ANIMATION_USER_AGENT);
      return animationResponse(productId, frames, startedAt, null);
    }
    const response = await fetch(product.manifestUrl, {
      signal: controller.signal,
      headers: { Accept: "application/json", "User-Agent": ANIMATION_USER_AGENT },
    });
    if (!response.ok) throw new Error(`Manifest provider returned ${response.status}`);
    if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("json")) {
      throw new Error("Manifest provider returned the wrong media type");
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MANIFEST_MAX_BYTES) {
      throw new Error("Animation manifest exceeds its response budget");
    }
    const text = await response.text();
    const manifestBytes = new TextEncoder().encode(text).byteLength;
    if (manifestBytes > MANIFEST_MAX_BYTES) {
      throw new Error("Animation manifest exceeds its response budget");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error("Animation manifest is not valid JSON");
    }
    if (!Array.isArray(raw)) throw new Error("Animation manifest is not an array");
    const frames = normalizeTimeSeries(
      raw.flatMap((value): Array<{ url: string; time_tag: string }> => {
        const frame = (value ?? {}) as RawFrame;
        if (typeof frame.url !== "string") return [];
        const file = frame.url.split("/").pop() ?? "";
        if (typeof frame.time_tag !== "string" || !/^[A-Za-z0-9_.-]+\.(?:png|jpe?g)$/i.test(file)) return [];
        return [{
          url: `/api/solar/frame?product=${encodeURIComponent(productId)}&file=${encodeURIComponent(file)}`,
          time_tag: frame.time_tag,
        }];
      }),
      // A time_tag may be a forecast time (OVATION runs ahead of the clock).
      { timestamp: (frame) => frame.time_tag, maxRows: product.maxFrames, maxFutureMs: 24 * 60 * 60_000 },
    );
    return animationResponse(productId, frames, startedAt, manifestBytes);
  } catch (cause) {
    console.warn(JSON.stringify({
      event: "solar_media_fetch",
      kind: "animation-manifest",
      productId,
      outcome: "failure",
      durationMs: Date.now() - startedAt,
      message: cause instanceof Error ? cause.message : "Animation unavailable",
    }));
    return new Response(
      JSON.stringify({ error: { code: "ANIMATION_UNAVAILABLE", message: cause instanceof Error ? cause.message : "Animation unavailable" } }),
      { status: 502, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
    );
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Frame ──────────────────────────────────────────────────────────────────

export async function handleSolarFrame(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, OPTIONS" } });
  const limited = applyRateLimit(request, "solar/frame", 240, 60);
  if (limited) return limited;
  const url = new URL(request.url);
  const productId = url.searchParams.get("product") ?? "";
  const file = url.searchParams.get("file") ?? "";
  if (!isSolarAnimationProduct(productId) || !/^[A-Za-z0-9_.-]+\.(?:png|jpe?g)$/i.test(file)) {
    return new Response(null, { status: 400, headers: { "Cache-Control": "no-store" } });
  }
  const product = SOLAR_ANIMATION_PRODUCTS[productId];
  // An archive or named-manifest frame is only ever a recent frame name of the
  // product's own channel or camera, and size.
  const frameUrl = "archive" in product
    ? archivedFrameUrl(product.archive, file)
    : "named" in product
      ? namedFrameUrl(product.named, file)
      : `${product.frameBaseUrl}${file}`;
  if (frameUrl === null) return new Response(null, { status: 400, headers: { "Cache-Control": "no-store" } });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const upstream = await fetch(frameUrl, {
      signal: controller.signal,
      headers: { Accept: "image/*", "User-Agent": "Propulse/2.0 (Solar Animation Frame)" },
    });
    if (!upstream.ok) return new Response(null, { status: 502, headers: { "Cache-Control": "no-store" } });
    const contentType = upstream.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("image/")) return new Response(null, { status: 502 });
    const bytes = await upstream.arrayBuffer();
    if (bytes.byteLength > 6_000_000) return new Response(null, { status: 502 });
    // A frame's name is its observation time, so its bytes never change and
    // browsers may keep it as long as the edge does (#2350). The GSFC and
    // LASCO listings name frames under 24 h old and this route serves those
    // names for two days, so a day in a browser never outlives the name.
    return new Response(bytes, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control":
          "public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400, stale-if-error=604800, immutable",
      },
    });
  } catch {
    return new Response(null, { status: 502, headers: { "Cache-Control": "no-store" } });
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Upstream selection ─────────────────────────────────────────────────────

type UpstreamAttempt<T, F> =
  | { ok: true; value: T; observedMs: number | null }
  | { ok: false; failure: F };

type SelectedUpstream<T, F> = UpstreamAttempt<T, F> & { upstreamIndex: number };

function parseHttpDateMs(value: string | null): number | null {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function isWithinHardTtl(observedMs: number | null, product: SolarImageProduct): boolean {
  return observedMs !== null && Date.now() - observedMs <= product.hardTtlSeconds * 1_000;
}

/**
 * True while the client would label the image current: within the stale age
 * of the upstream that sent it, which for a backup instrument is the backup's
 * own (SUVI 195's 40 minutes, not AIA 193's hour).
 */
function isCurrent(observedMs: number | null, product: SolarImageProduct, upstream: SolarImageUpstream): boolean {
  const staleAfterSeconds =
    upstream.backup?.staleAfterSeconds ?? product.staleAfterSeconds ?? product.softTtlSeconds;
  return observedMs !== null && Date.now() - observedMs <= staleAfterSeconds * 1_000;
}

/** Each upstream attempt's own deadline. */
const UPSTREAM_DEADLINE_MS = 8_000;
/**
 * The whole selection's deadline. Vercel Edge must start a response within
 * 25 s; with three upstreams at 8 s each a hung primary and first fallback
 * would leave the last one 1 s, so it gets what remains of 22 s instead.
 */
const SELECTION_BUDGET_MS = 22_000;
/**
 * The Propulse archive's attempt deadline. `selectUpstream` holds it back
 * from every upstream before the archive, so live upstreams that hang
 * cannot use the time the archive needs.
 */
const ARCHIVE_ATTEMPT_TIMEOUT_MS = 4_000;

/**
 * The time held back from attempt `index` for the Propulse archive
 * upstreams after it. Nothing is held back when this deployment has no
 * archive, since it is then never asked.
 */
function reservedAfter(upstreams: readonly SolarImageUpstream[], index: number): number {
  if (!isSolarMediaArchiveConfigured()) return 0;
  const archives = upstreams.slice(index + 1).filter((upstream) => "supabaseArchive" in upstream).length;
  return archives * ARCHIVE_ATTEMPT_TIMEOUT_MS;
}

/** A success beats a failure; between successes, the later image wins (undated ranks last). */
function isFresher<T, F>(candidate: UpstreamAttempt<T, F>, best: UpstreamAttempt<T, F>): boolean {
  if (!candidate.ok) return false;
  if (!best.ok) return true;
  return (candidate.observedMs ?? -Infinity) > (best.observedMs ?? -Infinity);
}

/**
 * Try a product's upstreams in order, one at a time, and stop at the first
 * whose image is current (within the product's stale age, or a backup's own,
 * so the client labels it Current). Until then every image that arrives competes on its
 * observation time and the latest wins, so an upstream that lags or has
 * frozen (GSFC's `latest_512` files since 21 Sep 2026, #2378) never hides a
 * later frame further down the chain. When no image is current the latest
 * one is returned, so the client still reports its true age; when every
 * upstream failed, the first upstream's failure is returned. A backup
 * instrument is skipped while the product's own instrument has already sent
 * an image within the hard TTL, so a stale frame of the product itself is
 * not swapped for a different instrument's view. A product without
 * fallbacks makes exactly one attempt and returns it as is.
 * Each attempt gets its own deadline, `attemptDeadlineAt`: `deadlineAt` less
 * the archive time held back for the archive upstreams after it, so the
 * archive still gets its full attempt when every live upstream hangs. An
 * upstream whose deadline has passed is skipped, but a later archive
 * upstream is still tried.
 */
async function selectUpstream<T, F>(
  product: SolarImageProduct,
  deadlineAt: number,
  attempt: (
    upstream: SolarImageUpstream,
    upstreamIndex: number,
    attemptDeadlineAt: number,
  ) => Promise<UpstreamAttempt<T, F>>,
): Promise<SelectedUpstream<T, F>> {
  const { upstreams } = product;
  const attemptDeadlineAt = (index: number) => deadlineAt - reservedAfter(upstreams, index);
  let best: SelectedUpstream<T, F> = { ...(await attempt(upstreams[0], 0, attemptDeadlineAt(0))), upstreamIndex: 0 };
  for (let upstreamIndex = 1; upstreamIndex < upstreams.length; upstreamIndex += 1) {
    if (best.ok && isCurrent(best.observedMs, product, upstreams[best.upstreamIndex])) break;
    const ownImageInHardTtl =
      best.ok && !upstreams[best.upstreamIndex].backup && isWithinHardTtl(best.observedMs, product);
    if (upstreams[upstreamIndex].backup && ownImageInHardTtl) continue;
    const upstreamDeadlineAt = attemptDeadlineAt(upstreamIndex);
    if (Date.now() >= upstreamDeadlineAt) continue;
    const candidate: SelectedUpstream<T, F> = {
      ...(await attempt(upstreams[upstreamIndex], upstreamIndex, upstreamDeadlineAt)),
      upstreamIndex,
    };
    if (isFresher(candidate, best)) best = candidate;
  }
  return best;
}

// ─── Observation time ───────────────────────────────────────────────────────

/** Short enough that the index never outlasts the 8 s image deadline it runs beside. */
const OBSERVED_AT_INDEX_TIMEOUT_MS = 3_000;
const OBSERVED_AT_INDEX_MAX_BYTES = 4_096;
/**
 * TAI − UTC, fixed by IERS at 37 s since the 2017-01-01 leap second. HMI slot
 * times are TAI: JSOC's own hmi_latest page lists the slot burned in as
 * `20261001_154500` as `20261001_154423 UTC`.
 */
const TAI_MINUS_UTC_MS = 37_000;

/**
 * Where a served image's observation time came from: its upstream's index,
 * the archive file name, the file's `Last-Modified`, or the Propulse
 * archive's row (the frame's original observation time).
 */
type ObservedFrom = "index" | "file-name" | "last-modified" | "propulse-archive";

interface IndexedObservation {
  observedMs: number;
  /** The index file's own `Last-Modified`, when it sent one. */
  indexModifiedMs: number | null;
}

/** The UTC observation time an index names, or null when the body is not in the expected shape. */
function parseObservedAtIndex(body: string): number | null {
  const firstLine = body.split("\n", 1)[0].replace(/\r$/, "");
  const match = /^Time +(\d{8}_\d{6})$/.exec(firstLine);
  const taiMs = match ? parseCompactTimestamp(match[1]) : null;
  return taiMs === null ? null : taiMs - TAI_MINUS_UTC_MS;
}

/** Reads an observation-time index. Never rejects: any failure is null. */
async function readObservedAtIndex(
  source: SolarObservedAtSource,
  signal: AbortSignal,
  productId: SolarImageProductId,
  startedAt: number,
): Promise<IndexedObservation | null> {
  const warn = (outcome: string) =>
    console.warn(JSON.stringify({ event: "solar_media_fetch", kind: "observed-at-index", productId, source: source.kind, outcome, durationMs: Date.now() - startedAt }));
  try {
    const response = await fetch(source.url, {
      signal,
      headers: { Accept: "text/plain", "User-Agent": "Propulse/2.0 (Solar Media)" },
    });
    if (!response.ok) {
      warn("http-error");
      return null;
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > OBSERVED_AT_INDEX_MAX_BYTES) {
      warn("payload-too-large");
      return null;
    }
    const body = await response.text();
    if (body.length > OBSERVED_AT_INDEX_MAX_BYTES) {
      warn("payload-too-large");
      return null;
    }
    const observedMs = parseObservedAtIndex(body);
    if (observedMs === null) {
      warn("malformed");
      return null;
    }
    return { observedMs, indexModifiedMs: parseHttpDateMs(response.headers.get("last-modified")) };
  } catch (cause) {
    // An index cancelled because its image attempt already ended is not a failure.
    if (isErrorNamed(cause, "TimeoutError")) warn("timeout");
    else if (!signal.aborted) warn("failure");
    return null;
  }
}

/**
 * Pairs an index's observation time with the image actually received, or
 * returns null when the index cannot be shown to describe those bytes:
 *
 * - The image's `Last-Modified` is required. An observation later than the
 *   moment the image file was written cannot be the frame in that file; the
 *   index has moved to a newer frame, so the time is suspect.
 * - JSOC writes `image_times` before it copies the slot to `HMI_latest_*`, so
 *   an index modified after the image names a slot the image does not hold yet.
 */
function pairIndexedObservation(
  indexed: IndexedObservation | null,
  imageModifiedMs: number | null,
): number | null {
  if (indexed === null || imageModifiedMs === null) return null;
  if (indexed.observedMs > imageModifiedMs) return null;
  if (indexed.indexModifiedMs === null || indexed.indexModifiedMs > imageModifiedMs) return null;
  return indexed.observedMs;
}

// ─── Image ──────────────────────────────────────────────────────────────────

function imageError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: { code: "IMAGE_UNAVAILABLE", message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

interface UpstreamImage {
  bytes: ArrayBuffer;
  contentType: string;
  etag: string | null;
  lastModified: string | null;
  observedFrom: ObservedFrom;
  /** Who served the bytes when it was not the product's own provider. */
  provider?: string;
  /** The frame an image URL can name to get these bytes again, at any of its sizes. */
  frame: SolarImageFrame | null;
}

/**
 * The name image-meta gives an archived frame, `archive-YYYYMMDDTHHMMSSZ`:
 * its observation time, to the second, as the collector names the stored
 * object. The image route reads that exact frame back (`serveArchivedFrame`),
 * so a product that only shows named frames (AIA 193, which may serve a
 * backup) can show an archived one. Archived frames have one size.
 */
const ARCHIVED_FRAME_PATTERN = /^archive-(\d{8})T(\d{6})Z$/;

function archivedFrameId(observedMs: number): string {
  const iso = new Date(observedMs).toISOString();
  return `archive-${iso.slice(0, 19).replace(/[-:]/g, "")}Z`;
}

function archivedFrameTime(frameId: string): number | null {
  const match = ARCHIVED_FRAME_PATTERN.exec(frameId);
  return match ? parseCompactTimestamp(`${match[1]}_${match[2]}`) : null;
}

/** The provider an archived frame is attributed to: its original publisher first. */
function archivedProvider(provider: string): string {
  return `${provider} via Propulse archive`;
}

const USER_AGENT = "Propulse/2.0 (Solar Media)";

type ImageLog = (outcome: string, detail?: Record<string, unknown>) => void;

/** Validates and reads one upstream image response. A failure is a ready-to-send error. */
async function readImageResponse(
  response: Response,
  product: SolarImageProduct,
  log: ImageLog,
): Promise<{ ok: true; image: Omit<UpstreamImage, "observedFrom" | "frame"> } | { ok: false; failure: Response }> {
  if (!response.ok) {
    log("http-error", { upstreamStatus: response.status });
    return { ok: false, failure: imageError(`Image provider returned HTTP ${response.status}`, 502) };
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("image/")) {
    log("wrong-content-type", { contentType: contentType || "unknown" });
    return { ok: false, failure: imageError(`Image provider returned ${contentType || "an unknown media type"}`, 502) };
  }
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > product.maxBytes) {
    log("payload-too-large", { upstreamBytes: contentLength });
    return { ok: false, failure: imageError("Solar image exceeds its response budget", 502) };
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > product.maxBytes) {
    log("payload-too-large", { upstreamBytes: bytes.byteLength });
    return { ok: false, failure: imageError("Solar image exceeds its response budget", 502) };
  }
  return {
    ok: true,
    image: {
      bytes,
      contentType,
      etag: response.headers.get("etag"),
      lastModified: response.headers.get("last-modified"),
    },
  };
}

/**
 * One upstream image GET with its own deadline, cut short so it ends by
 * `deadlineAt`. Metadata uses this same GET so a HEAD that succeeds while
 * the image GET fails cannot pick a different upstream. An archive or
 * manifest upstream first reads its listing for the newest frame, within
 * the same deadline, and that frame's file name is the observation time. When a fixed upstream names an observation-time index,
 * the index is read beside the GET under a 3 s deadline, so the attempt
 * still ends within its 8 s image deadline; when the index fails or cannot
 * be paired with these bytes, the image's `Last-Modified` is the observation
 * time. The Propulse archive upstream reads the collector's newest stored
 * frame under its own 4 s deadline; its row carries the observation time and
 * the original provider, and the frame is named so the image route can serve
 * it back. A failure is a ready-to-send error.
 */
async function fetchUpstreamImage(
  upstream: SolarImageUpstream,
  product: SolarImageProduct,
  productId: SolarImageProductId,
  upstreamIndex: number,
  startedAt: number,
  deadlineAt: number,
  kind: "image" | "image-metadata" = "image",
): Promise<UpstreamAttempt<UpstreamImage, Response>> {
  const log: ImageLog = (outcome, detail) =>
    console.warn(JSON.stringify({ event: "solar_media_fetch", kind, productId, upstreamIndex, outcome, ...detail, durationMs: Date.now() - startedAt }));
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    Math.max(
      0,
      Math.min(
        "supabaseArchive" in upstream ? ARCHIVE_ATTEMPT_TIMEOUT_MS : UPSTREAM_DEADLINE_MS,
        deadlineAt - Date.now(),
      ),
    ),
  );
  const indexController = new AbortController();
  const indexTimeout = setTimeout(
    () => indexController.abort(new DOMException("Observation index deadline", "TimeoutError")),
    OBSERVED_AT_INDEX_TIMEOUT_MS,
  );
  const getImage = (url: string) =>
    fetch(url, { signal: controller.signal, headers: { Accept: "image/*", "User-Agent": USER_AGENT } });
  try {
    if ("supabaseArchive" in upstream) {
      const archived = await readArchivedSolarFrame(productId, controller.signal, product.maxBytes, {
        newestWithinSeconds: product.hardTtlSeconds,
      });
      if (!archived.ok) {
        log(`archive-${archived.outcome}`, { upstreamStatus: archived.upstreamStatus });
        return { ok: false, failure: imageError(archived.message, 502) };
      }
      const { bytes, contentType, observedMs, provider, sha256 } = archived.value;
      return {
        ok: true,
        value: {
          bytes,
          contentType,
          etag: `"${sha256}"`,
          lastModified: null,
          observedFrom: "propulse-archive",
          provider: archivedProvider(provider),
          frame: { id: archivedFrameId(observedMs), sizes: [] },
        },
        observedMs,
      };
    }
    if ("newestIn" in upstream) {
      const source = upstream.newestIn;
      // A LASCO frame is found the way #2248 finds it and is never pinned;
      // an SDO or SUVI frame comes back with the name its image URLs pin.
      const newest = source.kind === "soho-lasco" || source.kind === "swpc-animation"
        ? { ...(await findNewestLascoFrame(source, controller.signal, USER_AGENT)), frame: null }
        : await findNewestFrame(source, controller.signal, USER_AGENT);
      if (!newest.ok) {
        log(newest.outcome, { upstreamStatus: newest.upstreamStatus, contentType: newest.contentType });
        return { ok: false, failure: imageError(newest.message, 502) };
      }
      const read = await readImageResponse(await getImage(newest.url), product, log);
      if (!read.ok) return read;
      return {
        ok: true,
        value: { ...read.image, observedFrom: "file-name", frame: newest.frame },
        observedMs: newest.observedMs,
      };
    }
    const source = upstream.observedAtSource;
    const pending = getImage(upstream.url);
    const indexed = source ? readObservedAtIndex(source, indexController.signal, productId, startedAt) : null;
    const read = await readImageResponse(await pending, product, log);
    if (!read.ok) return read;
    const lastModifiedMs = parseHttpDateMs(read.image.lastModified);
    const indexedMs = indexed ? pairIndexedObservation(await indexed, lastModifiedMs) : null;
    return {
      ok: true,
      value: { ...read.image, observedFrom: indexedMs !== null ? "index" : "last-modified", frame: null },
      observedMs: indexedMs ?? lastModifiedMs,
    };
  } catch (cause) {
    const timedOut = isErrorNamed(cause, "AbortError", "TimeoutError");
    log(timedOut ? "timeout" : "failure");
    return {
      ok: false,
      failure: imageError(timedOut ? "Solar image provider timed out" : "Solar image provider is unavailable", timedOut ? 504 : 502),
    };
  } finally {
    clearTimeout(timeout);
    clearTimeout(indexTimeout);
    indexController.abort();
  }
}

export async function handleSolarImage(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: { Allow: "GET, OPTIONS", "Access-Control-Allow-Methods": "GET, OPTIONS" },
    });
  }
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET, OPTIONS" } });
  }
  const limited = applyRateLimit(request, "solar/image", 120, 60);
  if (limited) return limited;
  const params = new URL(request.url).searchParams;
  const productId = params.get("product") ?? "";
  const frameId = params.get("frame");
  const sizeParam = params.get("size");
  // An archive-only product (the 3D Sun's 2048 px AIA 193, #2610) has no
  // live upstream: only the archived frames /api/solar/sun3d-frame names.
  if (isSolarArchiveOnlyProduct(productId)) {
    if (frameId === null || !frameId.startsWith("archive-")) {
      return imageError("This product serves archived frames only", 400);
    }
    if (sizeParam !== null) return imageError("An archived frame has one size", 400);
    return serveArchivedFrame(SOLAR_ARCHIVE_ONLY_PRODUCTS[productId], productId, frameId);
  }
  if (!isSolarImageProduct(productId)) return imageError("Unknown solar image product", 400);
  const product = SOLAR_IMAGE_PRODUCTS[productId];
  if (frameId !== null || sizeParam !== null) {
    return serveNamedFrame(product, productId, frameId, sizeParam);
  }
  const startedAt = Date.now();
  const deadlineAt = startedAt + SELECTION_BUDGET_MS;
  const selected = await selectUpstream(product, deadlineAt, (upstream, upstreamIndex, attemptDeadlineAt) =>
    fetchUpstreamImage(upstream, product, productId, upstreamIndex, startedAt, attemptDeadlineAt),
  );
  if (!selected.ok) return selected.failure;
  const { bytes, contentType, etag, lastModified, observedFrom } = selected.value;
  console.info(JSON.stringify({ event: "solar_media_fetch", kind: "image", productId, upstreamIndex: selected.upstreamIndex, outcome: "success", durationMs: Date.now() - startedAt, responseBytes: bytes.byteLength, contentType, observedFrom, observationAgeMs: selected.observedMs !== null ? Math.max(0, Date.now() - selected.observedMs) : null }));
  return new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": `public, s-maxage=${product.softTtlSeconds}, stale-while-revalidate=${product.softTtlSeconds}, stale-if-error=${product.hardTtlSeconds}`,
      ...(etag ? { ETag: etag } : {}),
      ...(lastModified ? { "Last-Modified": lastModified } : {}),
      "X-Solar-Product": productId,
    },
  });
}

/**
 * Serves the frame the metadata route named, at the requested size, with no
 * upstream selection: every size of a frame is the same observation, so a
 * card and its enlarged view can never disagree. A frame never changes, so
 * it is cached as immutable, but only for what is left of its hard-TTL
 * window: past it this route refuses the name, and no cache may outlive
 * that. A size without a frame is
 * refused rather than picking the newest frame again, and a frame is served
 * only while it is within the hard TTL, so the route never becomes an
 * archive proxy. An `archive-…` name is a frame the Propulse archive kept,
 * read back by `serveArchivedFrame` under the same window.
 */
async function serveNamedFrame(
  product: SolarImageProduct,
  productId: SolarImageProductId,
  frameId: string | null,
  sizeParam: string | null,
): Promise<Response> {
  if (frameId === null) return imageError("A size needs the frame it applies to", 400);
  if (frameId.startsWith("archive-")) {
    if (sizeParam !== null) return imageError("An archived frame has one size", 400);
    return product.upstreams.some((upstream) => "supabaseArchive" in upstream)
      ? serveArchivedFrame(product, productId, frameId)
      : imageError("Unknown frame for this product", 400);
  }
  let size: SolarImageSize | null = null;
  if (sizeParam !== null) {
    const parsed = /^\d{1,4}$/.test(sizeParam) ? Number(sizeParam) : Number.NaN;
    if (!isSolarImageSize(parsed)) return imageError("Unsupported image size", 400);
    size = parsed;
  }
  let named: { url: string; observedMs: number } | null = null;
  for (const upstream of product.upstreams) {
    const source = pinnableFrameSource(upstream);
    if (!source) continue;
    named = namedFrame(source, frameId, size);
    if (named) break;
  }
  if (!named) return imageError("Unknown frame for this product", 400);
  const nowMs = Date.now();
  // Like the playback frame route, any name this route would not have issued
  // is a 400: a frame is only ever one observed within the hard TTL.
  if (named.observedMs > nowMs + 5 * 60_000 || nowMs - named.observedMs > product.hardTtlSeconds * 1_000) {
    return imageError("Frame is outside this product's window", 400);
  }
  const startedAt = nowMs;
  const log: ImageLog = (outcome, detail) =>
    console.warn(JSON.stringify({ event: "solar_media_fetch", kind: "image-frame", productId, size, outcome, ...detail, durationMs: Date.now() - startedAt }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_DEADLINE_MS);
  try {
    const response = await fetch(named.url, {
      signal: controller.signal,
      headers: { Accept: "image/*", "User-Agent": USER_AGENT },
    });
    const read = await readImageResponse(response, product, log);
    if (!read.ok) return read.failure;
    const { bytes, contentType, etag, lastModified } = read.image;
    console.info(JSON.stringify({ event: "solar_media_fetch", kind: "image-frame", productId, size, outcome: "success", durationMs: Date.now() - startedAt, responseBytes: bytes.byteLength, contentType, observationAgeMs: Math.max(0, Date.now() - named.observedMs) }));
    const windowLeft = Math.max(0, Math.floor((named.observedMs + product.hardTtlSeconds * 1_000 - Date.now()) / 1_000));
    return new Response(bytes, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": `public, max-age=${windowLeft}, s-maxage=${windowLeft}, immutable`,
        ...(etag ? { ETag: etag } : {}),
        ...(lastModified ? { "Last-Modified": lastModified } : {}),
        "X-Solar-Product": productId,
      },
    });
  } catch (cause) {
    const timedOut = isErrorNamed(cause, "AbortError", "TimeoutError");
    log(timedOut ? "timeout" : "failure");
    return imageError(timedOut ? "Solar image provider timed out" : "Solar image provider is unavailable", timedOut ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Serves the archived frame image-meta named, read back from the Propulse
 * archive by its observation time under the archive's own deadline, and
 * cached like any named frame: immutable, for what is left of its hard-TTL
 * window. Only an archived product (one whose upstreams end with the
 * archive, or an archive-only one; the callers check) and only a frame
 * observed within its hard TTL is read; anything else is a 400 with no
 * request, so the route never becomes a reader of the whole archive.
 */
async function serveArchivedFrame(
  product: Pick<SolarImageProduct, "hardTtlSeconds" | "maxBytes">,
  productId: SolarImageProductId | SolarArchiveOnlyProductId,
  frameId: string,
): Promise<Response> {
  const observedMs = archivedFrameTime(frameId);
  const nowMs = Date.now();
  if (observedMs === null) return imageError("Unknown frame for this product", 400);
  if (observedMs > nowMs + 5 * 60_000 || nowMs - observedMs > product.hardTtlSeconds * 1_000) {
    return imageError("Frame is outside this product's window", 400);
  }
  const log: ImageLog = (outcome, detail) =>
    console.warn(JSON.stringify({ event: "solar_media_fetch", kind: "image-frame", productId, outcome, ...detail, durationMs: Date.now() - nowMs }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ARCHIVE_ATTEMPT_TIMEOUT_MS);
  try {
    const archived = await readArchivedSolarFrame(productId, controller.signal, product.maxBytes, { observedMs });
    if (!archived.ok) {
      log(`archive-${archived.outcome}`, { upstreamStatus: archived.upstreamStatus });
      return imageError(archived.message, 502);
    }
    const { bytes, contentType, sha256 } = archived.value;
    console.info(JSON.stringify({ event: "solar_media_fetch", kind: "image-frame", productId, outcome: "success", observedFrom: "propulse-archive", durationMs: Date.now() - nowMs, responseBytes: bytes.byteLength, contentType, observationAgeMs: Math.max(0, Date.now() - observedMs) }));
    const windowLeft = Math.max(0, Math.floor((observedMs + product.hardTtlSeconds * 1_000 - Date.now()) / 1_000));
    return new Response(bytes, {
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": `public, max-age=${windowLeft}, s-maxage=${windowLeft}, immutable`,
        ETag: `"${sha256}"`,
        "X-Solar-Product": productId,
      },
    });
  } catch (cause) {
    const timedOut = isErrorNamed(cause, "AbortError", "TimeoutError");
    log(timedOut ? "archive-timeout" : "archive-failure");
    return imageError(timedOut ? "The Propulse archive timed out" : "The Propulse archive is unavailable", timedOut ? 504 : 502);
  } finally {
    clearTimeout(timeout);
  }
}

// ─── Image metadata ─────────────────────────────────────────────────────────

export async function handleSolarImageMeta(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { Allow: "GET, OPTIONS" } });
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, OPTIONS" } });
  const limited = applyRateLimit(request, "solar/image-meta", 120, 60);
  if (limited) return limited;
  const productId = new URL(request.url).searchParams.get("product") ?? "";
  if (!isSolarImageProduct(productId)) {
    return new Response(JSON.stringify({ error: "Unknown image product" }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  const product = SOLAR_IMAGE_PRODUCTS[productId];
  const startedAt = Date.now();
  const deadlineAt = startedAt + SELECTION_BUDGET_MS;
  // Same GET as the image route. A HEAD can be fresh while that GET fails,
  // which would label the fallback image with the primary's timestamp.
  const selected = await selectUpstream(product, deadlineAt, (upstream, upstreamIndex, attemptDeadlineAt) =>
    fetchUpstreamImage(upstream, product, productId, upstreamIndex, startedAt, attemptDeadlineAt, "image-metadata"),
  );
  if (!selected.ok) {
    return new Response(
      JSON.stringify({ error: { code: "IMAGE_METADATA_UNAVAILABLE", message: "Image timestamp is temporarily unavailable" } }),
      { status: 502, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
    );
  }
  const observedAt = selected.observedMs !== null ? new Date(selected.observedMs).toISOString() : null;
  console.info(JSON.stringify({ event: "solar_media_fetch", kind: "image-metadata", productId, upstreamIndex: selected.upstreamIndex, outcome: "success", durationMs: Date.now() - startedAt, observedFrom: selected.value.observedFrom, observationAgeMs: selected.observedMs !== null ? Math.max(0, Date.now() - selected.observedMs) : null }));
  // A backup instrument is named as itself, never as the product it stands in for.
  const backup = product.upstreams[selected.upstreamIndex].backup;
  // Machine-readable, like the CME envelope's: clients mark an archived frame
  // without reading the provider string.
  const archived = selected.value.observedFrom === "propulse-archive";
  return new Response(
    JSON.stringify({
      product: productId,
      provider: backup?.provider ?? selected.value.provider ?? product.provider,
      observedAt,
      checkedAt: new Date().toISOString(),
      sourceUrl: backup?.sourceUrl ?? product.sourceUrl,
      ...(archived ? { source: { id: "propulse-archive", fallback: true } } : {}),
      frame: selected.value.frame,
      backup: backup
        ? {
            label: backup.label,
            shortLabel: backup.shortLabel,
            title: backup.title,
            description: backup.description,
            alt: backup.alt,
            staleAfterSeconds: backup.staleAfterSeconds,
          }
        : null,
    }),
    {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, s-maxage=${product.softTtlSeconds}, stale-while-revalidate=${product.softTtlSeconds}, stale-if-error=${product.hardTtlSeconds}`,
      },
    },
  );
}
