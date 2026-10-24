import type {
  SolarArchiveDirectory,
  SolarFrameManifest,
  SolarImageProduct,
  SolarImageProductId,
  SolarImageUpstream,
} from "./mediaProducts";

/**
 * Frame widths in px the image route serves from GSFC's browse archive.
 * GSFC also publishes 4096 px, but no surface draws an SDO frame wider than
 * 2048 device px (the 4K wall's frames are about 430 px), so it is not served.
 */
export const SOLAR_IMAGE_SIZES = [512, 1024, 2048] as const;
export type SolarImageSize = (typeof SOLAR_IMAGE_SIZES)[number];

/** Cards are drawn from this size, and no surface is given a smaller one. */
export const CARD_SOLAR_IMAGE_SIZE: SolarImageSize = 1024;

export function isSolarImageSize(value: number): value is SolarImageSize {
  return (SOLAR_IMAGE_SIZES as readonly number[]).includes(value);
}

/**
 * The frame the metadata route picked. Every image URL for it names the same
 * frame, so a card, its enlarged view and the wall show one observation at
 * whatever size each draws. `sizes` is empty when the upstream publishes a
 * single size.
 */
export interface SolarImageFrame {
  id: string;
  sizes: readonly SolarImageSize[];
}

/**
 * The smallest offered size that covers `devicePx` (the drawn size in CSS px
 * times `devicePixelRatio`), never below the card size and never above
 * `max`. Null when the frame offers none of those sizes; its URL then asks
 * for the upstream's one file.
 */
export function chooseSolarImageSize(
  devicePx: number,
  offered: readonly SolarImageSize[],
  max: SolarImageSize,
): SolarImageSize | null {
  const usable = offered
    .filter((size) => size >= CARD_SOLAR_IMAGE_SIZE && size <= max)
    .sort((a, b) => a - b);
  if (usable.length === 0) return null;
  return usable.find((size) => size >= devicePx) ?? usable[usable.length - 1];
}

/**
 * The source of an upstream whose frames an image URL can name: GSFC's SDO
 * archive or the SUVI manifest. Null for a fixed URL and for LASCO, whose
 * newest frame is found but not pinned.
 */
export function pinnableFrameSource(
  upstream: SolarImageUpstream,
): SolarArchiveDirectory | SolarFrameManifest | null {
  if (!("newestIn" in upstream)) return null;
  const source = upstream.newestIn;
  return source.kind === "gsfc-browse" || source.kind === "swpc-suvi"
    ? source
    : null;
}

/** True when the metadata route can name a frame for this product, so its image waits for that name. */
export function hasPinnableFrames(product: SolarImageProduct): boolean {
  return product.upstreams.some(
    (upstream) => pinnableFrameSource(upstream) !== null,
  );
}

/**
 * One named frame's image. A frame never changes, so the URL carries no
 * refresh bucket; `retry` changes only for a recovery attempt.
 */
export function solarFrameImageUrl(
  productId: SolarImageProductId,
  frameId: string,
  size: SolarImageSize | null,
  retry = 0,
): string {
  const sizePart = size === null ? "" : `&size=${size}`;
  const retryPart = retry === 0 ? "" : `&retry=${retry}`;
  return `/api/solar/image?product=${encodeURIComponent(productId)}&frame=${encodeURIComponent(frameId)}${sizePart}${retryPart}`;
}
