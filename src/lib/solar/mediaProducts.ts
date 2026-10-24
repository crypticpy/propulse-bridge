export type SolarImageProductId =
  | "drap-global"
  | "drap-10mhz"
  | "drap-20mhz"
  | "aurora-north"
  | "aurora-south"
  | "synoptic-map"
  | "sunspot-hmi"
  | "aia-193"
  | "aia-304"
  | "aia-171"
  | "aia-211"
  | "hmi-magnetogram"
  | "aia-131"
  | "aia-094"
  | "lasco-c2"
  | "lasco-c3";

export type SolarAnimationProductId =
  | "drap-global"
  | "aurora-north"
  | "aurora-south"
  | "lasco-c2"
  | "lasco-c3"
  | "aia-131"
  | "aia-094";

/**
 * A plain-text index, published beside an image, that names the image's
 * observation time. Used when the image file's `Last-Modified` (its publish
 * time) lags the observation by tens of minutes.
 *
 * - `jsoc-image-times`: JSOC's `images/image_times`, whose first line is
 *   `Time YYYYMMDD_HHMMSS`, the HMI slot time in TAI. JSOC writes it several
 *   minutes before it copies that slot to the `HMI_latest_*` files, so it is
 *   only paired with an image file modified after it.
 *
 * The proxy falls back to `Last-Modified` whenever the index fails, is
 * malformed, or cannot describe the bytes it served.
 */
export type SolarObservedAtSource = { kind: "jsoc-image-times"; url: string };

/**
 * A dated archive directory whose newest matching file is the latest frame.
 * The file name carries the observation time, so no other index is read.
 *
 * - `gsfc-browse`: GSFC's SDO browse archive, `<baseUrl>YYYY/MM/DD/`, with
 *   files named `YYYYMMDD_HHMMSS_<file>`, the UTC observation time (the time
 *   burned into the image caption). The proxy asks Apache to list the
 *   matching files only (`?C=N;O=D;P=*_<file>`). GSFC creates each day's
 *   directory days ahead and leaves it empty, so just after 00:00 UTC the
 *   newest frame is in the previous day's directory. Each frame is
 *   published at 512, 1024, 2048 and 4096 px in the same minute under the
 *   same timestamp (`<stamp>_<size>_<channel>.jpg`), so a frame picked from
 *   the listing of one size is fetched at another by swapping the size.
 */
export interface SolarArchiveDirectory {
  kind: "gsfc-browse";
  baseUrl: string;
  /** File-name suffix after the timestamp, `<size>_<channel>.jpg`, e.g. `1024_0193.jpg`. */
  file: string;
}

/**
 * Where a LASCO coronagraph's newest frame is found. Both name each file
 * `YYYYMMDD_HHMM_<file>`, the UTC observation time burned into the frame, so
 * no `Last-Modified` is read.
 *
 * - `soho-lasco`: SOHO's LASCO archive, `<baseUrl>YYYY/<camera>/YYYYMMDD/`,
 *   listed like GSFC's (`?C=N;O=D;P=*_<file>`). Its newest frame is the same
 *   file as SOHO's `realtime/<camera>/1024/latest.jpg` (byte-identical on
 *   1 Oct 2026), which carries only a `Last-Modified`. SOHO creates a day's
 *   directory with its first frame, so before then it answers 404.
 * - `swpc-animation`: a NOAA SWPC animation manifest, a JSON array of
 *   `{ url }` naming 24 h of 512 px frames, read from `frameBaseUrl`.
 */
export type SolarLascoSource =
  | { kind: "soho-lasco"; baseUrl: string; camera: "c2" | "c3"; file: string }
  | { kind: "swpc-animation"; manifestUrl: string; frameBaseUrl: string; file: string };

/**
 * A JSON manifest naming a feed's recent frames, newest by the time in each
 * file name. The file name carries the observation time.
 *
 * - `swpc-suvi`: NOAA SWPC's GOES SUVI animation manifest, a JSON array of
 *   `{ url }` naming files `or_suvi-l2-ci<channel>_g<NN>_s<start>Z_e<end>Z_v<version>.png`
 *   under `frameBaseUrl`. Each is a composite of the exposures between the
 *   start and end stamps, and the start stamp is the time burned into its
 *   caption. SWPC caches its directory listing for an hour and the manifest
 *   for a minute, so the manifest is read.
 */
export interface SolarFrameManifest {
  kind: "swpc-suvi";
  manifestUrl: string;
  frameBaseUrl: string;
  /** SUVI wavelength channel in the file names, e.g. `195`. */
  channel: string;
}

/**
 * How a card describes an upstream that is a different instrument from the
 * product it stands in for, so a backup is never read as the primary.
 */
export interface SolarImageBackup {
  /** Flags the backup above the title, e.g. `Backup instrument`; the title names it. */
  label: string;
  /** The wall's frame label, which has room for about 17 characters. */
  shortLabel: string;
  title: string;
  description: string;
  alt: string;
  provider: string;
  sourceUrl: string;
  /** Stale-label age for this feed, which differs from the product's own. */
  staleAfterSeconds: number;
}

export type SolarImageUpstream = (
  | {
      url: string;
      /** Where this upstream's observation time comes from. Absent: its `Last-Modified`. */
      observedAtSource?: SolarObservedAtSource;
    }
  | { newestIn: SolarArchiveDirectory | SolarFrameManifest | SolarLascoSource }
  /**
   * The newest frame the Railway collector archived for this product in
   * Supabase (#2236; api/_lib/solarMediaArchive.ts), dated by its original
   * observation time and attributed as "<provider> via Propulse archive".
   * image-meta flags it `source: { id: "propulse-archive", fallback: true }`
   * and names it `archive-YYYYMMDDTHHMMSSZ`, a frame the image route serves
   * back by that name. Always the last upstream: it is the last good frame,
   * not a live feed.
   * Skipped without a request when the server has no Supabase env. Every
   * product with a `newestIn` upstream ends with it, and the collector's
   * SOLAR_FRAME_PRODUCTS names the same products (mediaArchiveParity.test.ts).
   */
  | { supabaseArchive: true }
) & {
  /** Present when this upstream is a different instrument standing in for the product. */
  backup?: SolarImageBackup;
};

export interface SolarImageTimeWording {
  label: string;
  noun: string;
}

export interface SolarImageProduct {
  id: SolarImageProductId;
  title: string;
  description: string;
  alt: string;
  provider: string;
  sourceUrl: string;
  /**
   * Upstreams tried in order. The first is read first; the rest are tried when
   * it fails or its image is past the stale age (`staleAfterSeconds`, else
   * `softTtlSeconds`). The proxy serves the first upstream whose image is
   * within the stale age; when none is, it serves the image with the latest
   * observation time it received, so a frozen file never beats a later frame
   * (#2378) and the client still labels an old image stale or too old. A
   * `backup` upstream is skipped while the product's own image is within
   * `hardTtlSeconds`, so a stale own frame is not swapped for another
   * instrument's view.
   */
  upstreams: readonly [SolarImageUpstream, ...SolarImageUpstream[]];
  /** Client refresh bucket and edge cache lifetime. */
  softTtlSeconds: number;
  /**
   * Observation age after which the image is labelled stale. Absent: the
   * soft TTL. Set it where the upstream publishes frames well after they were
   * observed, so a frame that is as new as the feed allows still reads current.
   */
  staleAfterSeconds?: number;
  /**
   * What the cards call the image's time: `label` heads a dated time ("Image
   * time 5m ago"), `noun` names it when it is missing ("Checking observation
   * timestamp…"). Absent: "Image time" and "observation timestamp". Set it
   * where the time is not an observation, e.g. a forecast's publish time.
   */
  timeWording?: SolarImageTimeWording;
  hardTtlSeconds: number;
  maxBytes: number;
  animation?: SolarAnimationProductId;
}

/**
 * Stale-label ages for SDO, from the observation times measured on 1 Oct 2026
 * plus room for a missed update. GSFC's browse frames arrive every 10 to 12
 * minutes and are published about 6 minutes after they are observed, so with
 * the 5-minute edge cache a served AIA frame is up to about 25 minutes old.
 * JSOC's HMI frames are 30 to 50 minutes old when published. With the
 * 5-minute soft TTL every SDO card would read stale even when the feed is on
 * time.
 */
const GSFC_AIA_STALE_AFTER_SECONDS = 3_600;
const JSOC_HMI_STALE_AFTER_SECONDS = 5_400;
/**
 * SUVI composites start every 4 minutes and were written 5 to 10 minutes
 * after their start on 1 Oct 2026; with SWPC's 1-minute manifest cache and
 * the edge cache a served frame is up to about 20 minutes old.
 */
const SWPC_SUVI_STALE_AFTER_SECONDS = 2_400;

/**
 * Stale-label age for SOHO LASCO. SOHO downlinks LASCO in passes, so frames
 * (12 minutes apart) are published 25 minutes to 4 hours after observation,
 * and a gap between passes leaves no new frame for 3 to 4 hours. Replaying
 * SOHO's own file times for 30 Sep and 1 Oct 2026, the newest published
 * frame was a median 1 h old, 3.3 to 3.4 h at the 90th percentile and at
 * most 4.5 h (C2) and 5.3 h (C3). A 4 h label keeps an on-time feed current
 * and calls out a pass that is later than usual.
 */
const SOHO_LASCO_STALE_AFTER_SECONDS = 14_400;
/**
 * NOAA publishes an OVATION aurora map every 5 minutes (the 24-hour
 * manifests, recorded 1 Oct 2026). The edge serves an image for up to
 * 5 minutes plus 5 of stale-while-revalidate, so a served map on schedule is
 * up to about 15 minutes old; the label allows one missed update on top.
 */
const OVATION_STALE_AFTER_SECONDS = 1_200;
/**
 * Each OVATION map prints its own valid time, model run and L1 observation
 * time; `Last-Modified` is only when NOAA published it.
 */
const OVATION_TIME_WORDING: SolarImageTimeWording = {
  label: "Forecast published",
  noun: "forecast publish time",
};
const OBSERVATION_TIME_WORDING: SolarImageTimeWording = {
  label: "Image time",
  noun: "observation timestamp",
};

/** The product's own time wording, or the observation wording when it sets none. */
export function solarImageTimeWording(
  product: SolarImageProduct,
): SolarImageTimeWording {
  return product.timeWording ?? OBSERVATION_TIME_WORDING;
}

const GSFC_BROWSE_URL = "https://sdo.gsfc.nasa.gov/assets/img/browse/";
const SOHO_LASCO_ARCHIVE_URL = "https://soho.nascom.nasa.gov/data/REPROCESSING/Completed/";
const SWPC_ANIMATION_URL = "https://services.swpc.noaa.gov/products/animations/";
const SWPC_ANIMATION_FRAMES_URL = "https://services.swpc.noaa.gov/images/animations/";
/** NOAA SWPC's 24 h of a LASCO camera's 512 px frames: the image's fallback and the camera's playback. */
function swpcLasco(camera: "c2" | "c3"): Extract<SolarLascoSource, { kind: "swpc-animation" }> {
  return {
    kind: "swpc-animation",
    manifestUrl: `${SWPC_ANIMATION_URL}lasco-${camera}.json`,
    frameBaseUrl: `${SWPC_ANIMATION_FRAMES_URL}lasco-${camera}/`,
    file: `${camera}_512.jpg`,
  };
}
/** Names the slot of `HMI_latest_color_Ic_*` only; the magnetogram GIF is a different, unlisted frame. */
const JSOC_IMAGE_TIMES_URL = "https://jsoc1.stanford.edu/data/hmi/images/image_times";

export const SOLAR_IMAGE_PRODUCTS: Record<SolarImageProductId, SolarImageProduct> = {
  "drap-global": {
    id: "drap-global",
    title: "Global D-RAP absorption",
    description: "Estimated highest frequency affected by sunlit-side D-region absorption.",
    alt: "NOAA global D-RAP map with its complete frequency legend",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/d-region-absorption-predictions-d-rap",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/d-rap/global.png" }],
    softTtlSeconds: 300,
    hardTtlSeconds: 3_600,
    maxBytes: 6_000_000,
    animation: "drap-global",
  },
  "drap-10mhz": {
    id: "drap-10mhz",
    title: "10 MHz absorption",
    description: "Modeled D-region absorption affecting the 10 MHz region.",
    alt: "NOAA 10 MHz D-RAP absorption map with complete legend",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/d-region-absorption-predictions-d-rap",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/d-rap/global_f10.png" }],
    softTtlSeconds: 300,
    hardTtlSeconds: 3_600,
    maxBytes: 6_000_000,
  },
  "drap-20mhz": {
    id: "drap-20mhz",
    title: "20 MHz absorption",
    description: "Modeled D-region absorption affecting the 20 MHz region.",
    alt: "NOAA 20 MHz D-RAP absorption map with complete legend",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/d-region-absorption-predictions-d-rap",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/d-rap/global_f20.png" }],
    softTtlSeconds: 300,
    hardTtlSeconds: 3_600,
    maxBytes: 6_000_000,
  },
  "aurora-north": {
    id: "aurora-north",
    title: "Northern aurora forecast",
    description: "NOAA OVATION auroral probability forecast for the Northern Hemisphere.",
    alt: "NOAA northern hemisphere aurora forecast with full map legend",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/aurora-30-minute-forecast",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/aurora-forecast-northern-hemisphere.jpg" }],
    softTtlSeconds: 300,
    staleAfterSeconds: OVATION_STALE_AFTER_SECONDS,
    timeWording: OVATION_TIME_WORDING,
    hardTtlSeconds: 3_600,
    maxBytes: 6_000_000,
    animation: "aurora-north",
  },
  "aurora-south": {
    id: "aurora-south",
    title: "Southern aurora forecast",
    description: "NOAA OVATION auroral probability forecast for the Southern Hemisphere.",
    alt: "NOAA southern hemisphere aurora forecast with full map legend",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/aurora-30-minute-forecast",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/aurora-forecast-southern-hemisphere.jpg" }],
    softTtlSeconds: 300,
    staleAfterSeconds: OVATION_STALE_AFTER_SECONDS,
    timeWording: OVATION_TIME_WORDING,
    hardTtlSeconds: 3_600,
    maxBytes: 6_000_000,
    animation: "aurora-south",
  },
  "synoptic-map": {
    id: "synoptic-map",
    title: "Solar synoptic map",
    description: "A full-Sun synoptic view assembled by NOAA SWPC.",
    alt: "NOAA solar synoptic map with annotations and coordinate edges visible",
    provider: "NOAA SWPC",
    sourceUrl: "https://www.swpc.noaa.gov/products/solar-synoptic-map",
    upstreams: [{ url: "https://services.swpc.noaa.gov/images/synoptic-map.jpg" }],
    softTtlSeconds: 900,
    hardTtlSeconds: 7_200,
    maxBytes: 6_000_000,
  },
  "sunspot-hmi": {
    id: "sunspot-hmi",
    title: "SDO HMI sunspots",
    description: "Latest SDO HMI continuum image for visible sunspot structure.",
    alt: "NASA SDO HMI full solar disk showing visible sunspots",
    provider: "NASA SDO / JSOC",
    sourceUrl: "https://jsoc1.stanford.edu/hmi_latest",
    upstreams: [
      {
        url: "https://jsoc1.stanford.edu/data/hmi/images/latest/HMI_latest_color_Ic_1024x1024.jpg",
        observedAtSource: { kind: "jsoc-image-times", url: JSOC_IMAGE_TIMES_URL },
      },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_HMIIC.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: JSOC_HMI_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "aia-193": {
    id: "aia-193",
    title: "SDO AIA 193\u00a0Å coronal holes",
    description:
      "Latest SDO AIA 193\u00a0Å extreme-ultraviolet image showing coronal holes.",
    alt: "NASA SDO AIA 193 angstrom full solar disk showing coronal holes",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0193.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0193.jpg" },
      {
        newestIn: {
          kind: "swpc-suvi",
          manifestUrl: "https://services.swpc.noaa.gov/products/animations/suvi-primary-195.json",
          frameBaseUrl: "https://services.swpc.noaa.gov/images/animations/suvi/primary/195/",
          channel: "195",
        },
        backup: {
          label: "Backup instrument",
          shortLabel: "SUVI 195 · BACKUP",
          title: "GOES SUVI 195\u00a0Å coronal holes",
          description:
            "SDO AIA 193\u00a0Å is unavailable; this is a similar view from another spacecraft.",
          alt: "NOAA GOES SUVI 195 angstrom full solar disk showing coronal holes",
          provider: "NOAA GOES SUVI 195\u00a0Å",
          sourceUrl: "https://www.swpc.noaa.gov/products/goes-solar-ultraviolet-imager-suvi",
          staleAfterSeconds: SWPC_SUVI_STALE_AFTER_SECONDS,
        },
      },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "aia-304": {
    id: "aia-304",
    title: "SDO AIA 304\u00a0Å chromosphere",
    description:
      "Latest SDO AIA 304\u00a0Å extreme-ultraviolet image showing chromospheric structure.",
    alt: "NASA SDO AIA 304 angstrom full solar disk showing chromospheric structure",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0304.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0304.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "aia-171": {
    id: "aia-171",
    title: "SDO AIA 171\u00a0Å quiet corona",
    description:
      "Latest SDO AIA 171\u00a0Å extreme-ultraviolet image showing quiet coronal loops.",
    alt: "NASA SDO AIA 171 angstrom full solar disk showing quiet coronal loops",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0171.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0171.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "aia-211": {
    id: "aia-211",
    title: "SDO AIA 211\u00a0Å active regions",
    description:
      "Latest SDO AIA 211\u00a0Å extreme-ultraviolet image highlighting active regions.",
    alt: "NASA SDO AIA 211 angstrom full solar disk highlighting active regions",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0211.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0211.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "hmi-magnetogram": {
    id: "hmi-magnetogram",
    title: "SDO HMI magnetogram",
    description: "Latest SDO HMI line-of-sight magnetogram of the solar disk.",
    alt: "NASA SDO HMI full solar disk magnetogram showing magnetic polarity",
    provider: "NASA SDO / JSOC",
    sourceUrl: "https://jsoc1.stanford.edu/hmi_latest",
    upstreams: [
      { url: "https://jsoc1.stanford.edu/data/hmi/images/latest/HMI_latest_Mag_1024x1024.gif" },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_HMIB.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: JSOC_HMI_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
  "aia-131": {
    id: "aia-131",
    title: "SDO AIA 131\u00a0Å flare plasma",
    description:
      "Latest SDO AIA 131\u00a0Å image: a flaring region is the brightest spot, from plasma near 10 million K.",
    alt: "NASA SDO AIA 131 angstrom full solar disk showing hot flare plasma",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0131.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0131.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
    animation: "aia-131",
  },
  "aia-094": {
    id: "aia-094",
    title: "SDO AIA 94\u00a0Å hot corona",
    description:
      "Latest SDO AIA 94\u00a0Å image of plasma near 6 million K, which brightens over flaring active regions.",
    alt: "NASA SDO AIA 94 angstrom full solar disk showing hot active-region plasma",
    provider: "NASA SDO / GSFC",
    sourceUrl: "https://sdo.gsfc.nasa.gov/data/",
    upstreams: [
      { newestIn: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "1024_0094.jpg" } },
      { url: "https://sdo.gsfc.nasa.gov/assets/img/latest/latest_512_0094.jpg" },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 300,
    staleAfterSeconds: GSFC_AIA_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
    animation: "aia-094",
  },
  "lasco-c2": {
    id: "lasco-c2",
    title: "SOHO LASCO C2 coronagraph",
    description:
      "The inner corona out to 6 solar radii, with the disk blocked: a CME first shows here as a bright cloud leaving the Sun.",
    alt: "SOHO LASCO C2 coronagraph image of the inner solar corona around the occulting disk",
    provider: "SOHO LASCO (ESA/NASA)",
    sourceUrl: "https://soho.nascom.nasa.gov/data/realtime-images.html",
    upstreams: [
      {
        newestIn: { kind: "soho-lasco", baseUrl: SOHO_LASCO_ARCHIVE_URL, camera: "c2", file: "c2_1024.jpg" },
      },
      { newestIn: swpcLasco("c2") },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 600,
    staleAfterSeconds: SOHO_LASCO_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
    animation: "lasco-c2",
  },
  "lasco-c3": {
    id: "lasco-c3",
    title: "SOHO LASCO C3 coronagraph",
    description:
      "The outer corona out to 30 solar radii: follow a CME as it expands away from the Sun. One heading for Earth looks like a ring, a halo.",
    alt: "SOHO LASCO C3 coronagraph image of the outer solar corona and background stars",
    provider: "SOHO LASCO (ESA/NASA)",
    sourceUrl: "https://soho.nascom.nasa.gov/data/realtime-images.html",
    upstreams: [
      {
        newestIn: { kind: "soho-lasco", baseUrl: SOHO_LASCO_ARCHIVE_URL, camera: "c3", file: "c3_1024.jpg" },
      },
      { newestIn: swpcLasco("c3") },
      { supabaseArchive: true },
    ],
    softTtlSeconds: 600,
    staleAfterSeconds: SOHO_LASCO_STALE_AFTER_SECONDS,
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
    animation: "lasco-c3",
  },
};

export type SolarArchiveOnlyProductId = "aia-193-2048";

/**
 * A product the Railway collector archives (#2236) that no image card shows.
 * The 3D Sun (#2610; docs/designs/sun-3d/DESIGN.md §J6) names its frames
 * through `/api/solar/sun3d-frame`, and the image route serves them back only
 * by their archived name (`archive-YYYYMMDDTHHMMSSZ`), never as a live feed.
 * Its collector twin is the SOLAR_FRAME_PRODUCTS entry of the same id, which
 * mediaArchiveParity.test.ts keeps in step with this one.
 */
export interface SolarArchiveOnlyProduct {
  id: SolarArchiveOnlyProductId;
  provider: string;
  /** The listing the collector picks this product's frames from. */
  source: SolarArchiveDirectory;
  /** A frame older than this is never named or served. */
  hardTtlSeconds: number;
  maxBytes: number;
}

export const SOLAR_ARCHIVE_ONLY_PRODUCTS: Record<
  SolarArchiveOnlyProductId,
  SolarArchiveOnlyProduct
> = {
  // GSFC's 2048 px AIA 193 frame, about 472 KB (2 Oct 2026). The archive
  // keeps it on a ladder back to 48 h (supabase/migrations/20261003140000);
  // like aia-193, a frame is served for 24 h.
  "aia-193-2048": {
    id: "aia-193-2048",
    provider: "NASA SDO / GSFC",
    source: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: "2048_0193.jpg" },
    hardTtlSeconds: 86_400,
    maxBytes: 6_000_000,
  },
};

export function isSolarArchiveOnlyProduct(
  value: string,
): value is SolarArchiveOnlyProductId {
  return Object.prototype.hasOwnProperty.call(SOLAR_ARCHIVE_ONLY_PRODUCTS, value);
}

/**
 * An animation's frame list. A NOAA SWPC manifest whose frames carry a
 * `time_tag`; a SWPC manifest whose frames are dated only by their names,
 * `YYYYMMDD_HHMM_<file>` (LASCO), of which the last 24 h play; or a dated
 * archive read back `windowSeconds` from now, whose file names are the
 * observation times. Only the last two are observations: a `time_tag` may be
 * a forecast time.
 */
export type SolarAnimationProduct =
  | {
      manifestUrl: string;
      frameBaseUrl: string;
      maxFrames: number;
    }
  | {
      named: Extract<SolarLascoSource, { kind: "swpc-animation" }>;
      maxFrames: number;
    }
  | {
      archive: SolarArchiveDirectory;
      windowSeconds: number;
      maxFrames: number;
    };

/** The flare playback: GSFC's 512 px browse frames observed in the last 3 hours. */
function gsfcFlareLoop(channel: string): SolarAnimationProduct {
  return {
    archive: { kind: "gsfc-browse", baseUrl: GSFC_BROWSE_URL, file: `512_${channel}.jpg` },
    windowSeconds: 10_800,
    maxFrames: 24,
  };
}

export const SOLAR_ANIMATION_PRODUCTS: Record<SolarAnimationProductId, SolarAnimationProduct> = {
  "drap-global": {
    manifestUrl: "https://services.swpc.noaa.gov/products/animations/d-rap/global.json",
    frameBaseUrl: "https://services.swpc.noaa.gov/images/animations/d-rap/global/",
    maxFrames: 180,
  },
  "aurora-north": {
    manifestUrl: "https://services.swpc.noaa.gov/products/animations/ovation_north_24h.json",
    frameBaseUrl: "https://services.swpc.noaa.gov/images/animations/ovation/north/",
    maxFrames: 180,
  },
  "aurora-south": {
    manifestUrl: "https://services.swpc.noaa.gov/products/animations/ovation_south_24h.json",
    frameBaseUrl: "https://services.swpc.noaa.gov/images/animations/ovation/south/",
    maxFrames: 180,
  },
  // SWPC lists 24 h of 512 px LASCO frames with no time_tag; the newest 30
  // (about 6 h of a 12-minute cadence, longer across a downlink gap) is
  // enough to see a CME cross the field of view.
  "lasco-c2": { named: swpcLasco("c2"), maxFrames: 30 },
  "lasco-c3": { named: swpcLasco("c3"), maxFrames: 30 },
  "aia-131": gsfcFlareLoop("0131"),
  "aia-094": gsfcFlareLoop("0094"),
};

export function isSolarImageProduct(value: string): value is SolarImageProductId {
  return value in SOLAR_IMAGE_PRODUCTS;
}

export function isSolarAnimationProduct(
  value: string,
): value is SolarAnimationProductId {
  return value in SOLAR_ANIMATION_PRODUCTS;
}

/**
 * Build a cache-stable media URL that advances at the product's own cadence.
 *
 * A bare `/api/solar/image?product=…` URL never changes in a mounted `<img>`,
 * so browser image caches can keep a wall display on its first frame forever.
 * The shared time bucket keeps every client on the same CDN cache key for the
 * full soft-TTL window, then asks for the newly validated upstream frame.
 * `retry` changes only for an explicit/automatic recovery attempt.
 */
export function solarImageUrl(
  productId: SolarImageProductId,
  now = Date.now(),
  retry = 0,
): string {
  const product = SOLAR_IMAGE_PRODUCTS[productId];
  const refreshBucket = Math.floor(now / (product.softTtlSeconds * 1_000));
  return `/api/solar/image?product=${encodeURIComponent(productId)}&refresh=${refreshBucket}-${retry}`;
}

/** Metadata follows the exact same cache bucket as its image bytes. */
export function solarImageMetadataUrl(
  productId: SolarImageProductId,
  now = Date.now(),
  retry = 0,
): string {
  const product = SOLAR_IMAGE_PRODUCTS[productId];
  const refreshBucket = Math.floor(now / (product.softTtlSeconds * 1_000));
  return `/api/solar/image-meta?product=${encodeURIComponent(productId)}&refresh=${refreshBucket}-${retry}`;
}
