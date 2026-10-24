import { adaptSun3dFrame } from "../../src/lib/solar/sun3dFrameAdapter.js";
import {
  SOLAR_ARCHIVE_ONLY_PRODUCTS,
  SOLAR_IMAGE_PRODUCTS,
  isSolarArchiveOnlyProduct,
} from "../../src/lib/solar/mediaProducts.js";
import { SolarValidationError } from "../../src/lib/solar/normalization.js";
import {
  isSun3dFrameProduct,
  type Sun3dFrameProductId,
} from "../../src/lib/sun3d/frameProducts.js";
import type { Sun3dFrameRow } from "../../src/lib/solar/sun3dFrameAdapter.js";
import {
  SolarPayloadError,
  SolarRequestError,
  SolarUpstreamError,
  createSolarHandler,
} from "../_lib/solarHandler.js";
import {
  readArchivedSolarFrameRow,
  type ArchivedFrameQuery,
} from "../_lib/solarMediaArchive.js";

/*
 * #2610 (sun-3d P0d, docs/designs/sun-3d/DESIGN.md §J6, §J7): the newest
 * archived frame of an SDO disk product, named by the image route's
 * archived-frame URL, with where the disk sits in it and the Sun's B0 and L0.
 * `?product=` picks the product (default `aia-193`); `?at=` asks for the
 * frame nearest a past instant instead (the disk loop, §G2).
 *
 * Only the archive index row is read here; the image route reads the frame's
 * bytes when the URL is asked for. Both bound a frame by the product's own
 * hard TTL, so this route never names a frame the image route refuses.
 *
 * A Node function, not Edge (DESIGN.md §J7). Node runs this file unbundled
 * under its ESM loader, so every relative import in its graph carries its
 * `.js` extension.
 */

const DEFAULT_PRODUCT: Sun3dFrameProductId = "aia-193";

function requestedProduct(params: URLSearchParams): Sun3dFrameProductId {
  const product = params.get("product") ?? DEFAULT_PRODUCT;
  if (!isSun3dFrameProduct(product)) {
    throw new SolarRequestError("Unknown 3D Sun frame product");
  }
  return product;
}

/** How far from `at` the frame named for it may be (DESIGN.md §G2). */
const AT_WINDOW_MS = 30 * 60_000;
/** A UTC instant, to the second or the millisecond: the loop's 20-min grid. */
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** The product's own hard TTL: how old a frame the image route still serves. */
function hardTtlSeconds(product: Sun3dFrameProductId): number {
  return isSolarArchiveOnlyProduct(product)
    ? SOLAR_ARCHIVE_ONLY_PRODUCTS[product].hardTtlSeconds
    : SOLAR_IMAGE_PRODUCTS[product].hardTtlSeconds;
}

/**
 * The archive query for the request: the newest frame inside the product's
 * window, or with `?at=` the frame nearest that instant, at most 30 min away
 * and never older than the window, so the image route serves what it names.
 */
function frameQuery(
  params: URLSearchParams,
  product: Sun3dFrameProductId,
): ArchivedFrameQuery {
  const windowSeconds = hardTtlSeconds(product);
  const at = params.get("at");
  if (at === null) return { newestWithinSeconds: windowSeconds };
  const atMs = UTC_INSTANT.test(at) ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) {
    throw new SolarRequestError("at must be a UTC instant (…Z)");
  }
  const now = Date.now();
  const oldestMs = now - windowSeconds * 1_000;
  if (atMs < oldestMs || atMs > now + AT_WINDOW_MS) {
    throw new SolarRequestError("at is outside the product's archive window");
  }
  return {
    nearestMs: atMs,
    fromMs: Math.max(atMs - AT_WINDOW_MS, oldestMs),
    toMs: atMs + AT_WINDOW_MS,
  };
}

async function loadFrameRow(
  signal: AbortSignal,
  request: Request,
): Promise<Sun3dFrameRow> {
  const params = new URL(request.url).searchParams;
  const product = requestedProduct(params);
  const read = await readArchivedSolarFrameRow(
    product,
    signal,
    frameQuery(params, product),
  );
  if (read.ok) {
    return {
      product,
      observedMs: read.value.observedMs,
      provider: read.value.provider,
    };
  }
  switch (read.outcome) {
    case "empty":
      throw new SolarValidationError(read.message, "empty");
    case "http-error":
      throw new SolarUpstreamError(read.message, read.upstreamStatus ?? 502);
    case "too-large":
      throw new SolarPayloadError(read.message, "PAYLOAD_TOO_LARGE");
    case "malformed-row":
      throw new SolarValidationError(read.message);
    default:
      // not-configured: the deployment lacks the archive's env.
      throw new Error(read.message);
  }
}

const handler = createSolarHandler({
  sourceId: "sdo-sun3d-frame",
  load: (signal, _policy, request) => loadFrameRow(signal, request),
  adapt: (input) => adaptSun3dFrame(input),
});

export default { fetch: handler };
