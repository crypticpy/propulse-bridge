/**
 * #2610 (sun-3d P0d, docs/designs/sun-3d/DESIGN.md §J6): the newest archived
 * frame of a 3D Sun product, as `/api/solar/sun3d-frame` serves it. The frame
 * itself is served by the image route's archived-frame URL; this names it and
 * adds where the disk sits in it and which way the Sun's axis points then
 * (src/lib/sun3d/geometry.ts).
 *
 * Imported by api/ (a Node function), so every relative import carries `.js`.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { Sun3dFrame } from "./dataTypes.js";
import { SolarValidationError } from "./normalization.js";
import {
  SUN3D_FRAME_PRODUCTS,
  isSun3dFrameProduct,
  sun3dArchivedFrameUrl,
} from "../sun3d/frameProducts.js";
import { solarOrientation, sun3dDiskGeometry } from "../sun3d/geometry.js";

/** The archive row the route read, as its loader hands it on. */
export interface Sun3dFrameRow {
  product: string;
  observedMs: number;
  /** The frame's original publisher, from the archive row. */
  provider: string;
}

function rounded(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

export function adaptSun3dFrame(value: unknown): AdaptedProduct<Sun3dFrame> {
  const row =
    value && typeof value === "object" ? (value as Partial<Sun3dFrameRow>) : {};
  const { product, observedMs, provider } = row;
  if (
    typeof product !== "string" ||
    !isSun3dFrameProduct(product) ||
    typeof observedMs !== "number" ||
    !Number.isFinite(observedMs) ||
    typeof provider !== "string" ||
    provider.length === 0
  ) {
    throw new SolarValidationError(
      "Archived frame row does not describe a 3D Sun frame",
    );
  }
  const { kind, sizePx } = SUN3D_FRAME_PRODUCTS[product];
  const disk = sun3dDiskGeometry(kind, sizePx, observedMs);
  const { b0Deg, l0Deg } = solarOrientation(observedMs);
  const observedAt = new Date(observedMs).toISOString();
  return {
    data: {
      product,
      url: sun3dArchivedFrameUrl(product, observedMs),
      observedAt,
      source: provider,
      sizePx,
      diskX: disk.centreXPx,
      diskY: disk.centreYPx,
      diskR: rounded(disk.radiusPx, 2),
      b0: rounded(b0Deg, 3),
      l0: rounded(l0Deg, 3),
    },
    observedAt,
    // The archive row keeps no fetch time, and the collector fetched the
    // frame no earlier than it was observed. Dating the answer so keeps the
    // edge from serving it past the window in which the image route still
    // serves the frame it names (observed + hard TTL; createSolarHandler).
    fetchedAt: observedAt,
    provider: `${provider} via Propulse archive`,
  };
}
