/**
 * GOES SUVI 195 Å as the 3D Sun's standby image (docs/designs/sun-3d/
 * DESIGN.md §C4, §J7; P1c): SWPC's newest 195 Å composite, named by
 * `/api/solar/sun3d-suvi-frame` and served by the image route as a named
 * frame of AIA 193's SUVI backup upstream (`/api/solar/image?product=aia-193
 * &frame=<file>`), so no new image route or archive is involved.
 *
 * Checked on 3 Oct 2026 (§P): the manifest lists a 4-minute composite every
 * 4 minutes for the last 24 h; each is a 1280 px RGBA PNG (about 680 kB),
 * Sun-centred, solar north up, at SUVI's 2.5″ L2 plate scale, its caption
 * burned into the bottom 4 %. A limb fit on the 22:32 UT frame put the EUV
 * limb at about 385 px from (640, 640), against 384 px for the photosphere
 * from the plate scale.
 *
 * Pure. Imported by api/ (the route's adapter), so every relative import
 * carries `.js`.
 */
import { SOLAR_RADIUS_ARCSEC_AT_1AU, sunDistanceAu } from "./geometry.js";

/** The product id the scene and the route give SUVI's frame. */
export const SUN3D_SUVI_PRODUCT = "suvi-195";
export type Sun3dSuviProductId = typeof SUN3D_SUVI_PRODUCT;

/** Width and height of a SUVI composite, px. */
export const SUVI_FRAME_SIZE_PX = 1280;
/** SUVI L2 composites: 2.5″ per pixel. */
export const SUVI_PLATE_SCALE_ARCSEC = 2.5;

/**
 * One of SWPC's 195 Å composites: `or_suvi-l2-ci195_g<NN>_s<start>Z_e<end>Z_v<version>.png`.
 * The start stamp is the observation time (the caption's time).
 */
const SUVI_195_FILE =
  /^or_suvi-l2-ci195_g\d{2}_s(\d{8})T(\d{6})Z_e\d{8}T\d{6}Z_v\d+-\d+-\d+\.png$/;

/** The start stamp `YYYYMMDDTHHMMSS` of an instant, as SUVI's file names write it. */
function suviStamp(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "");
}

/**
 * True when `file` is a 195 Å composite whose start stamp is `observedMs`
 * to the second: the only frame name the client lets the loader fetch.
 */
export function isSuviFrameFileAt(file: string, observedMs: number): boolean {
  const match = SUVI_195_FILE.exec(file);
  return match !== null && `${match[1]}T${match[2]}` === suviStamp(observedMs);
}

/** Where the image route serves a SUVI composite back by its file name. */
export function sun3dSuviFrameUrl(file: string): string {
  return `/api/solar/image?product=aia-193&frame=${encodeURIComponent(file)}`;
}

/** The file a same-origin SUVI frame URL names, or null when it is not one. */
export function suviFrameFileOf(url: string): string | null {
  const prefix = "/api/solar/image?product=aia-193&frame=";
  if (!url.startsWith(prefix)) return null;
  const file = decodeURIComponent(url.slice(prefix.length));
  return sun3dSuviFrameUrl(file) === url && SUVI_195_FILE.test(file)
    ? file
    : null;
}

/** Where the photospheric disk sits in a SUVI composite observed at `observedMs`, px. */
export function suviDiskGeometry(observedMs: number): {
  centreXPx: number;
  centreYPx: number;
  radiusPx: number;
} {
  return {
    centreXPx: SUVI_FRAME_SIZE_PX / 2,
    centreYPx: SUVI_FRAME_SIZE_PX / 2,
    radiusPx:
      SOLAR_RADIUS_ARCSEC_AT_1AU /
      sunDistanceAu(observedMs) /
      SUVI_PLATE_SCALE_ARCSEC,
  };
}
