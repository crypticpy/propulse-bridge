/**
 * #2236: reads the collector's 30-day solar media archive, the last-good
 * fallback of the SDO image products and the CME product.
 *
 * The Railway collector stores the newest SDO frame of each product in the
 * private `solar-frames` bucket with a `solar_frame_archive` row, and each
 * distinct DONKI CMEAnalysis answer as a `solar_cme_snapshots` row
 * (supabase/migrations/20261001180000_solar_media_archive.sql). Both are
 * service-role only, so these reads carry SUPABASE_SERVICE_ROLE_KEY and run
 * server-side; nothing here reaches a browser.
 *
 * Without SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (local dev, tests) every
 * read answers `not-configured` without a request. Each read is bounded by
 * the caller's signal and never rejects except when that signal aborts or
 * the network fails. Loaded by Edge (the image routes) and Node
 * (api/solar/cme.ts) functions, so it imports nothing and uses only fetch and
 * Web Crypto.
 */

export const SOLAR_FRAMES_BUCKET = "solar-frames";

/** Mirrors the migration's storage_path check: `<product>/<YYYY-MM-DD>/<YYYYMMDDTHHMMSSZ>.<ext>`. */
const STORAGE_PATH_PATTERN =
  /^([a-z0-9][a-z0-9-]{0,63})\/\d{4}-\d{2}-\d{2}\/\d{8}T\d{6}Z\.(?:jpg|png|gif)$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
/** One frame row is about 300 bytes. */
const FRAME_ROW_MAX_BYTES = 8_192;
/**
 * DONKI's answer is capped at 1 MB when it is fetched; Postgres re-renders
 * the stored jsonb with a space after every `:` and `,`, so the row is read
 * under a looser cap.
 */
const CME_ROW_MAX_BYTES = 2_000_000;

export const FRAME_ROW_SELECT =
  "observed_at,provider,storage_path,content_type,bytes,sha256";
export const CME_ROW_SELECT = "analyses,confirmed_at,source_url";

export type ArchiveReadFailure =
  | "not-configured"
  | "http-error"
  | "too-large"
  | "malformed-row"
  | "empty"
  | "wrong-content-type"
  | "sha256-mismatch";

export type ArchiveRead<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      outcome: ArchiveReadFailure;
      message: string;
      upstreamStatus?: number;
    };

/** An archived frame's index row: what is stored, not the stored bytes. */
export interface ArchivedSolarFrameRow {
  observedMs: number;
  /** The frame's original provider, e.g. "NASA SDO / GSFC". */
  provider: string;
  /** The object's path in the bucket, `<product>/<YYYY-MM-DD>/<YYYYMMDDTHHMMSSZ>.<ext>`. */
  storagePath: string;
  sha256: string;
}

export interface ArchivedSolarFrame {
  bytes: ArrayBuffer;
  contentType: string;
  observedMs: number;
  /** The frame's original provider, e.g. "NASA SDO / GSFC". */
  provider: string;
  sha256: string;
}

export interface ArchivedCmeSnapshot {
  /** DONKI's own CMEAnalysis rows, unadapted. */
  analyses: unknown[];
  /** The last time DONKI returned exactly this answer, ISO 8601. */
  confirmedAt: string;
  sourceUrl: string;
}

interface ArchiveConfig {
  url: string;
  key: string;
}

function archiveConfig(): ArchiveConfig | null {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? { url, key } : null;
}

/** Whether the env names an archive to read; without one no read is attempted. */
export function isSolarMediaArchiveConfigured(): boolean {
  return archiveConfig() !== null;
}

const NOT_CONFIGURED = {
  ok: false,
  outcome: "not-configured",
  message: "The Propulse archive is not configured",
} as const;

function failure(
  outcome: ArchiveReadFailure,
  message: string,
  upstreamStatus?: number,
): ArchiveRead<never> {
  return {
    ok: false,
    outcome,
    message,
    ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
  };
}

/**
 * The archive never answers with a redirect. Vercel Edge's fetch refuses
 * `redirect: "error"` before sending anything, so a redirect is not followed
 * and its 3xx answer, never `ok`, fails the read as an HTTP error.
 */
const ARCHIVE_REDIRECT: RequestRedirect = "manual";

function serviceHeaders(config: ArchiveConfig, accept: string): HeadersInit {
  return {
    apikey: config.key,
    Authorization: `Bearer ${config.key}`,
    Accept: accept,
  };
}

/** GETs the newest row a PostgREST query names, or a failure. */
async function readNewestRow(
  config: ArchiveConfig,
  table: string,
  query: string,
  maxBytes: number,
  abortSignal: AbortSignal,
): Promise<ArchiveRead<Record<string, unknown>>> {
  const response = await fetch(`${config.url}/rest/v1/${table}?${query}`, {
    signal: abortSignal,
    redirect: ARCHIVE_REDIRECT,
    headers: serviceHeaders(config, "application/json"),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return failure(
      "http-error",
      `Archive index returned HTTP ${response.status}`,
      response.status,
    );
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return failure("too-large", "Archive index row exceeds its budget");
  }
  const text = await response.text();
  if (text.length > maxBytes)
    return failure("too-large", "Archive index row exceeds its budget");
  let rows: unknown;
  try {
    rows = JSON.parse(text);
  } catch {
    return failure("malformed-row", "Archive index answer is not JSON");
  }
  if (!Array.isArray(rows))
    return failure("malformed-row", "Archive index answer is not a row list");
  const [row] = rows as unknown[];
  if (row === undefined)
    return failure(
      "empty",
      "The Propulse archive holds nothing for this product yet",
    );
  if (row === null || typeof row !== "object" || Array.isArray(row)) {
    return failure("malformed-row", "Archive index row is not an object");
  }
  return { ok: true, value: row as Record<string, unknown> };
}

function isoInstantMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Which archived frame to read: the newest observed within the last
 * `newestWithinSeconds` (the product's hard TTL, so the site never names a
 * frame its image route refuses as too old), the one observed at exactly
 * `observedMs`, or the one nearest `nearestMs` observed inside
 * [`fromMs`, `toMs`] (the 3D Sun's disk loop, DESIGN.md §G2).
 */
export type ArchivedFrameQuery =
  | { newestWithinSeconds: number }
  | { observedMs: number }
  | { nearestMs: number; fromMs: number; toMs: number };

/**
 * The index row of one archived frame of `productId`, chosen by `query`,
 * without reading the frame itself: for a caller that only names the frame
 * (`/api/solar/sun3d-frame`), so the bytes are read once, by the route that
 * serves them.
 */
export async function readArchivedSolarFrameRow(
  productId: string,
  abortSignal: AbortSignal,
  query: ArchivedFrameQuery,
): Promise<ArchiveRead<ArchivedSolarFrameRow>> {
  const config = archiveConfig();
  if (!config) return NOT_CONFIGURED;
  return readFrameRow(config, productId, abortSignal, query);
}

/**
 * Of the nearest row on each side of `atMs`, the nearer; an archive failure
 * on either side is passed on rather than hidden behind the other side's row.
 */
function nearestRow(
  atMs: number,
  sides: ArchiveRead<Record<string, unknown>>[],
): ArchiveRead<Record<string, unknown>> {
  const failed = sides.find((side) => !side.ok && side.outcome !== "empty");
  if (failed) return failed;
  let best: { row: Record<string, unknown>; distance: number } | null = null;
  for (const side of sides) {
    if (!side.ok) continue;
    const ms = isoInstantMs(side.value.observed_at);
    const distance = ms === null ? Infinity : Math.abs(ms - atMs);
    if (!best || distance < best.distance) best = { row: side.value, distance };
  }
  return best ? { ok: true, value: best.row } : sides[0]!;
}

async function readFrameRow(
  config: ArchiveConfig,
  productId: string,
  abortSignal: AbortSignal,
  query: ArchivedFrameQuery,
): Promise<ArchiveRead<ArchivedSolarFrameRow>> {
  const observedMs = "observedMs" in query ? query.observedMs : undefined;
  const instant = (ms: number) =>
    encodeURIComponent(new Date(ms).toISOString());
  const readOne = (which: string) =>
    readNewestRow(
      config,
      "solar_frame_archive",
      `select=${FRAME_ROW_SELECT}&product=eq.${encodeURIComponent(productId)}&${which}&limit=1`,
      FRAME_ROW_MAX_BYTES,
      abortSignal,
    );
  let read: ArchiveRead<Record<string, unknown>>;
  if ("nearestMs" in query) {
    // PostgREST cannot order by distance, so the nearest row on each side.
    const at = Math.min(Math.max(query.nearestMs, query.fromMs), query.toMs);
    read = nearestRow(
      at,
      await Promise.all([
        readOne(
          `observed_at=gte.${instant(query.fromMs)}&observed_at=lte.${instant(at)}&order=observed_at.desc`,
        ),
        readOne(
          `observed_at=gt.${instant(at)}&observed_at=lte.${instant(query.toMs)}&order=observed_at.asc`,
        ),
      ]),
    );
  } else {
    read = await readOne(
      "observedMs" in query
        ? `observed_at=eq.${instant(query.observedMs)}`
        : `observed_at=gte.${instant(Date.now() - query.newestWithinSeconds * 1_000)}&order=observed_at.desc`,
    );
  }
  if (!read.ok) return read;
  const row = read.value;
  const rowObservedMs = isoInstantMs(row.observed_at);
  const path =
    typeof row.storage_path === "string"
      ? STORAGE_PATH_PATTERN.exec(row.storage_path)
      : null;
  if (
    rowObservedMs === null ||
    (observedMs !== undefined && rowObservedMs !== observedMs) ||
    path === null ||
    path[1] !== productId ||
    typeof row.provider !== "string" ||
    row.provider.length === 0 ||
    typeof row.sha256 !== "string" ||
    !SHA256_PATTERN.test(row.sha256)
  ) {
    return failure(
      "malformed-row",
      "Archive index row does not describe a stored frame",
    );
  }
  return {
    ok: true,
    value: {
      observedMs: rowObservedMs,
      provider: row.provider,
      storagePath: path[0],
      sha256: row.sha256,
    },
  };
}

/**
 * One archived frame of `productId`, chosen by `query`: its row, then its
 * object, whose bytes must hash to the row's sha256. `maxBytes` is the
 * product's own image budget.
 */
export async function readArchivedSolarFrame(
  productId: string,
  abortSignal: AbortSignal,
  maxBytes: number,
  query: ArchivedFrameQuery,
): Promise<ArchiveRead<ArchivedSolarFrame>> {
  const config = archiveConfig();
  if (!config) return NOT_CONFIGURED;
  const read = await readFrameRow(config, productId, abortSignal, query);
  if (!read.ok) return read;
  const row = read.value;

  const response = await fetch(
    `${config.url}/storage/v1/object/authenticated/${SOLAR_FRAMES_BUCKET}/${row.storagePath}`,
    {
      signal: abortSignal,
      redirect: ARCHIVE_REDIRECT,
      headers: serviceHeaders(config, "image/*"),
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    return failure(
      "http-error",
      `Archive storage returned HTTP ${response.status}`,
      response.status,
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("image/")) {
    await response.body?.cancel();
    return failure(
      "wrong-content-type",
      `Archive storage returned ${contentType || "an unknown media type"}`,
    );
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    return failure("too-large", "Archived frame exceeds its response budget");
  }
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > maxBytes)
    return failure("too-large", "Archived frame exceeds its response budget");
  if ((await sha256Hex(bytes)) !== row.sha256) {
    return failure(
      "sha256-mismatch",
      "Archived frame does not match its recorded sha256",
    );
  }
  return {
    ok: true,
    value: {
      bytes,
      contentType,
      observedMs: row.observedMs,
      provider: row.provider,
      sha256: row.sha256,
    },
  };
}

/** The most recently confirmed DONKI CMEAnalysis answer. */
export async function readArchivedCmeSnapshot(
  abortSignal: AbortSignal,
): Promise<ArchiveRead<ArchivedCmeSnapshot>> {
  const config = archiveConfig();
  if (!config) return NOT_CONFIGURED;
  const read = await readNewestRow(
    config,
    "solar_cme_snapshots",
    `select=${CME_ROW_SELECT}&order=confirmed_at.desc&limit=1`,
    CME_ROW_MAX_BYTES,
    abortSignal,
  );
  if (!read.ok) return read;
  const row = read.value;
  const confirmedMs = isoInstantMs(row.confirmed_at);
  if (
    confirmedMs === null ||
    !Array.isArray(row.analyses) ||
    typeof row.source_url !== "string" ||
    !row.source_url.startsWith("https://")
  ) {
    return failure(
      "malformed-row",
      "Archive index row does not describe a CME snapshot",
    );
  }
  return {
    ok: true,
    value: {
      analyses: row.analyses,
      confirmedAt: new Date(confirmedMs).toISOString(),
      sourceUrl: row.source_url,
    },
  };
}
