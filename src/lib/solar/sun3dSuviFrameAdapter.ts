/**
 * P1c (docs/designs/sun-3d/DESIGN.md §C4 "SUVI 195 · standby", §J7): SWPC's
 * newest GOES SUVI 195 Å composite, as `/api/solar/sun3d-suvi-frame` serves
 * it for the 3D Sun's standby image. The frame itself is served by the image
 * route as a named frame of AIA 193's SUVI backup upstream; this names it and
 * adds where the disk sits in it and which way the Sun's axis points then
 * (src/lib/sun3d/suviFrame.ts, src/lib/sun3d/geometry.ts).
 *
 * Imported by api/ (an Edge function), so every relative import carries
 * `.js`, like sun3dFrameAdapter.ts.
 */
import type { AdaptedProduct } from "./adapters.js";
import type { Sun3dFrame } from "./dataTypes.js";
import { SolarValidationError } from "./normalization.js";
import { solarOrientation } from "../sun3d/geometry.js";
import {
  SUN3D_SUVI_PRODUCT,
  SUVI_FRAME_SIZE_PX,
  isSuviFrameFileAt,
  suviDiskGeometry,
  sun3dSuviFrameUrl,
} from "../sun3d/suviFrame.js";

/** The manifest entry the route's loader picked, as it hands it on. */
export interface Sun3dSuviFrameRow {
  /** SWPC's file name, e.g. `or_suvi-l2-ci195_g19_s…Z_e…Z_v1-0-2.png`. */
  file: string;
  /** The file name's start stamp: the composite's observation time. */
  observedMs: number;
}

/**
 * Clock skew allowed before a frame counts as observed in the future: the
 * image route's own bound for a named frame (api/_lib/handlers/solarMedia.ts).
 */
const MAX_FUTURE_MS = 5 * 60_000;

function rounded(value: number, places: number): number {
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

/**
 * `hardTtlMs` is the policy's, which equals AIA 193's hard TTL: the image
 * route serves a named SUVI frame only within it, so a frame past it, or
 * more than 5 min ahead, is refused here rather than named.
 */
export function adaptSun3dSuviFrame(
  value: unknown,
  hardTtlMs: number,
): AdaptedProduct<Sun3dFrame> {
  const row =
    value && typeof value === "object"
      ? (value as Partial<Sun3dSuviFrameRow>)
      : {};
  const { file, observedMs } = row;
  if (
    typeof file !== "string" ||
    typeof observedMs !== "number" ||
    !Number.isFinite(observedMs) ||
    !isSuviFrameFileAt(file, observedMs)
  ) {
    throw new SolarValidationError(
      "Frame manifest entry is not a SUVI 195 Å composite observed at its start stamp",
    );
  }
  const nowMs = Date.now();
  if (nowMs - observedMs > hardTtlMs) {
    // The newest frame SWPC lists is past the window: no frame to name, as
    // `/api/solar/sun3d-frame` answers an archive with none inside it.
    throw new SolarValidationError(
      "SWPC's newest SUVI 195 Å frame is past the image window",
      "empty",
    );
  }
  if (observedMs > nowMs + MAX_FUTURE_MS) {
    throw new SolarValidationError(
      "SUVI 195 Å frame is observed in the future",
      "timestamp",
    );
  }
  const disk = suviDiskGeometry(observedMs);
  const { b0Deg, l0Deg } = solarOrientation(observedMs);
  const observedAt = new Date(observedMs).toISOString();
  return {
    data: {
      product: SUN3D_SUVI_PRODUCT,
      url: sun3dSuviFrameUrl(file),
      observedAt,
      source: "NOAA GOES SUVI",
      sizePx: SUVI_FRAME_SIZE_PX,
      diskX: disk.centreXPx,
      diskY: disk.centreYPx,
      diskR: rounded(disk.radiusPx, 2),
      b0: rounded(b0Deg, 3),
      l0: rounded(l0Deg, 3),
    },
    observedAt,
    // As in sun3dFrameAdapter.ts: dating the answer by the frame keeps the
    // edge from serving it past the window in which the image route still
    // serves the frame it names (observed + hard TTL; createSolarHandler).
    fetchedAt: observedAt,
    provider: "NOAA SWPC · GOES SUVI 195 Å",
  };
}
