import type { Sun3dImageKind } from "./geometry.js";

/**
 * The archived products the 3D Sun can wrap on its sphere (#2610;
 * docs/designs/sun-3d/DESIGN.md §J6, §J7): the SDO disk images the Railway
 * collector stores, named by the same ids as its SOLAR_FRAME_PRODUCTS. The
 * LASCO coronagraphs are archived too but show no disk, so they are not here.
 *
 * `sizePx` is the frame the collector stores (GSFC's `<size>_<channel>.jpg`,
 * JSOC's `_1k.jpg`); frameProducts.test.ts holds it to the collector's
 * own file names.
 */
export type Sun3dFrameProductId =
  | "aia-193"
  | "aia-193-2048"
  | "aia-304"
  | "aia-171"
  | "aia-211"
  | "aia-131"
  | "aia-094"
  | "sunspot-hmi"
  | "hmi-magnetogram";

export interface Sun3dFrameProduct {
  kind: Sun3dImageKind;
  /** Width and height of the stored frame, in px. */
  sizePx: number;
}

const AIA_1024: Sun3dFrameProduct = { kind: "sdo-aia", sizePx: 1024 };
const HMI_1024: Sun3dFrameProduct = { kind: "sdo-hmi", sizePx: 1024 };

export const SUN3D_FRAME_PRODUCTS: Readonly<
  Record<Sun3dFrameProductId, Sun3dFrameProduct>
> = {
  "aia-193": AIA_1024,
  "aia-193-2048": { kind: "sdo-aia", sizePx: 2048 },
  "aia-304": AIA_1024,
  "aia-171": AIA_1024,
  "aia-211": AIA_1024,
  "aia-131": AIA_1024,
  "aia-094": AIA_1024,
  "sunspot-hmi": HMI_1024,
  "hmi-magnetogram": HMI_1024,
};

/**
 * Where the image route serves an archived frame back by name: its
 * observation time to the second, `archive-YYYYMMDDTHHMMSSZ`, as the
 * collector names the stored object (api/_lib/handlers/solarMedia.ts).
 */
export function sun3dArchivedFrameUrl(
  product: Sun3dFrameProductId,
  observedMs: number,
): string {
  const stamp = new Date(observedMs)
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "");
  return `/api/solar/image?product=${product}&frame=archive-${stamp}Z`;
}

export function isSun3dFrameProduct(
  value: string,
): value is Sun3dFrameProductId {
  return Object.prototype.hasOwnProperty.call(SUN3D_FRAME_PRODUCTS, value);
}
