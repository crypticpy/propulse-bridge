import { SOLAR_IMAGE_PRODUCTS } from "../../src/lib/solar/mediaProducts";
import type { SolarArchiveDirectory } from "../../src/lib/solar/mediaProducts";
import {
  AGED_FRAME_MAX_GAP_MS,
  AGED_FRAME_OBSERVED_HEADER,
  parseAgedFrameRequest,
  type AgedFrameWavelength,
} from "../../src/lib/sun3d/agedFrame";
import { findClosestArchivedFrame } from "../_lib/handlers/solarImageArchive";
import { applyRateLimit } from "../_lib/rateLimit";

/*
 * The far side's image (docs/designs/sun-3d/DESIGN.md §C2 "Far side", §F4
 * row 20): the AIA frame GSFC's browse archive holds closest to a whole UTC
 * hour 10 to 30 days ago, as bytes, with its observation time in
 * `X-Observed-At`. The page asks for half a rotation ago, when today's far
 * side faced Earth, and projects the frame back onto the sphere itself.
 *
 * Its own route rather than a named frame of `/api/solar/image`: that one
 * serves a frame only within its product's 24 h hard TTL, and this one
 * serves frames two weeks old on purpose. GSFC sends no CORS headers, so
 * the bytes are proxied. A past hour's closest frame never changes once
 * the archive holds that day, so the answer is cached as immutable.
 */

export const config = { runtime: "edge" };

const USER_AGENT = "Propulse/2.0 (Solar Media)";
/** A 1024 px browse JPEG is about 140 kB; 304 Å runs larger. */
const FRAME_MAX_BYTES = 1_000_000;
const UPSTREAM_DEADLINE_MS = 8_000;
const ALLOW = { Allow: "GET, OPTIONS" };

/** The 1024 px channel of an AIA wavelength in GSFC's browse archive. */
function browseDirectory(
  wavelength: AgedFrameWavelength,
): SolarArchiveDirectory {
  for (const upstream of SOLAR_IMAGE_PRODUCTS[`aia-${wavelength}`].upstreams) {
    if ("newestIn" in upstream && upstream.newestIn.kind === "gsfc-browse") {
      return upstream.newestIn;
    }
  }
  throw new Error(`AIA ${wavelength} lists no GSFC browse upstream`);
}

function failure(
  status: number,
  code: string,
  message: string,
  cacheControl = "no-store",
): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
    },
  });
}

function logFailure(outcome: string, detail: Record<string, unknown>): void {
  console.warn(
    JSON.stringify({
      event: "solar_media_fetch",
      kind: "aged-frame",
      outcome,
      ...detail,
    }),
  );
}

async function serveAgedFrame(
  wavelength: AgedFrameWavelength,
  targetMs: number,
  signal: AbortSignal,
): Promise<Response> {
  const found = await findClosestArchivedFrame(
    browseDirectory(wavelength),
    targetMs,
    AGED_FRAME_MAX_GAP_MS,
    signal,
    USER_AGENT,
  );
  if (!found.ok) {
    logFailure(found.outcome, {
      wavelength,
      upstreamStatus: found.upstreamStatus,
    });
    return found.outcome === "listing-empty"
      ? // That hour's archive will not grow: a CDN may keep the answer.
        failure(404, "NO_FRAME", found.message, "public, s-maxage=3600")
      : failure(502, "IMAGE_UNAVAILABLE", found.message);
  }
  const response = await fetch(found.url, {
    signal,
    headers: { Accept: "image/*", "User-Agent": USER_AGENT },
  });
  if (!response.ok) {
    logFailure("http-error", { wavelength, upstreamStatus: response.status });
    return failure(
      502,
      "IMAGE_UNAVAILABLE",
      `Image archive returned HTTP ${response.status}`,
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("image/")) {
    logFailure("wrong-content-type", { wavelength, contentType });
    return failure(
      502,
      "IMAGE_UNAVAILABLE",
      `Image archive returned ${contentType || "an unknown media type"}`,
    );
  }
  const tooLarge = () =>
    failure(
      502,
      "IMAGE_UNAVAILABLE",
      "Solar image exceeds its response budget",
    );
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > FRAME_MAX_BYTES) {
    logFailure("payload-too-large", {
      wavelength,
      upstreamBytes: contentLength,
    });
    return tooLarge();
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > FRAME_MAX_BYTES) {
    logFailure("payload-too-large", {
      wavelength,
      upstreamBytes: bytes.byteLength,
    });
    return tooLarge();
  }
  return new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, s-maxage=31536000, immutable",
      [AGED_FRAME_OBSERVED_HEADER]: new Date(found.observedMs).toISOString(),
    },
  });
}

export default async function handleSun3dAgedFrame(
  request: Request,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: ALLOW });
  }
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: ALLOW });
  }
  const limited = applyRateLimit(request, "solar/sun3d-aged-frame", 60, 60);
  if (limited) return limited;
  const parsed = parseAgedFrameRequest(
    new URL(request.url).searchParams,
    Date.now(),
  );
  if (!parsed.ok) return failure(400, "INVALID_REQUEST", parsed.message);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_DEADLINE_MS);
  try {
    return await serveAgedFrame(
      parsed.wavelength,
      parsed.targetMs,
      controller.signal,
    );
  } catch (cause) {
    logFailure("network-error", {
      wavelength: parsed.wavelength,
      message: cause instanceof Error ? cause.message : String(cause),
    });
    return failure(502, "IMAGE_UNAVAILABLE", "Image archive is unreachable");
  } finally {
    clearTimeout(timeout);
  }
}
