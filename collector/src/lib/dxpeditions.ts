/**
 * NG3K "Announced DX Operations" (ADXO) parsing, shared by the collector's
 * `dxpeditions` job and /api/dx/dxpeditions (#4028).
 *
 * The page has no public API or RSS with structured fields, so this is a
 * defensive HTML scraper: rows that don't match the expected shape are
 * skipped individually rather than failing the whole page, and the upstream
 * read is capped so a redesigned or oversized page can't blow up the caller.
 * `parseAdxoPage` also reports how many table rows the page had, so the
 * collector can tell a drifted page (rows it cannot read) from a good one.
 *
 * This module imports nothing: api/ reaches it by relative path (Vercel
 * bundles functions without tsconfig paths) and the collector compiles it
 * under NodeNext. Its entry type restates src/types/dxpeditions.ts, which the
 * collector cannot import (rootDir); the api handler assigns its output to
 * that type, so a drift fails `typecheck:api`.
 *
 * Source: https://ng3k.com/Misc/adxo.html
 */

/** The `source` every entry carries; the registry's `ng3k-dxpeditions` provider. */
export const DXPEDITION_SOURCE = "NG3K ADXO";

// www.ng3k.com/adxo.html is only a meta-refresh stub (an HTML-level
// redirect fetch can't follow) — the table lives at /Misc/adxo.html
export const ADXO_URL = "https://ng3k.com/Misc/adxo.html";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 15_000;
/**
 * Rows the collector stores per poll and the endpoint reads, in page order.
 * The recorded page has 74; a page past this is truncated and reported.
 */
export const MAX_DXPEDITIONS_PER_POLL = 1_000;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DxpeditionEntry {
  callsign: string;
  entity: string;
  startDate: string; // ISO yyyy-mm-dd
  endDate: string; // ISO yyyy-mm-dd
  bands: string; // best-effort, as published in the info text
  modes: string; // best-effort, as published in the info text
  qslInfo: string;
  info: string;
  source: typeof DXPEDITION_SOURCE;
}

/** One read of the page: the entries it yielded and the table rows it had. */
export interface AdxoPage {
  entries: DxpeditionEntry[];
  /** `<tr class="adxoitem">` rows on the page, read or not. */
  rowCount: number;
}

export type AdxoFetchResult =
  | { status: "ok"; html: string }
  | { status: "unreachable"; httpStatus: number | null }
  | { status: "too_large" };

// ─── HTML parsing (regex-based — the edge runtime has no DOMParser) ─────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (lower.startsWith("#")) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[lower] ?? whole;
  });
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

const MONTHS: Record<string, string> = {
  Jan: "01",
  Feb: "02",
  Mar: "03",
  Apr: "04",
  May: "05",
  Jun: "06",
  Jul: "07",
  Aug: "08",
  Sep: "09",
  Oct: "10",
  Nov: "11",
  Dec: "12",
};

/** Parses ADXO's "YYYY Mon<DD>" date cells (no space before the day). */
export function parseAdxoDate(raw: string): string | null {
  const text = stripTags(raw);
  const match = /^(\d{4})\s+([A-Za-z]{3})(\d{1,2})$/.exec(text);
  if (!match) return null;
  const [, year, monthAbbrRaw, day] = match;
  const monthKey =
    monthAbbrRaw.slice(0, 1).toUpperCase() +
    monthAbbrRaw.slice(1).toLowerCase();
  const month = MONTHS[monthKey];
  if (!month) return null;
  const dayNum = Number(day);
  if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
  // A non-existent calendar date (e.g. Feb 30) would pass the shape above
  // but fail the store's date column and lose the whole poll's upsert:
  // drop the row here instead, where it counts as a skipped row.
  const ms = Date.UTC(Number(year), Number(month) - 1, dayNum);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() !== Number(month) - 1 ||
    check.getUTCDate() !== dayNum
  ) {
    return null;
  }
  return `${year}-${month}-${day.padStart(2, "0")}`;
}

/** Best-effort band-plan extraction (e.g. "160-6m", "40 20 15 10m"). */
function extractBands(info: string): string {
  const match = /\b\d{1,3}(?:[\s-]\d{1,3})*m\b/.exec(info);
  return match ? match[0] : "";
}

// AM/FM are matched case-sensitively (uppercase only): NG3K's info text
// commonly uses lowercase "fm"/"am" as shorthand for "from"/"at", which
// would otherwise be misread as the voice modes.
const MODE_TOKENS_CASE_INSENSITIVE = [
  "CW",
  "SSB",
  "FT8",
  "FT4",
  "RTTY",
  "PSK31",
  "PSK",
  "SSTV",
];
const MODE_TOKENS_CASE_SENSITIVE = ["AM", "FM"];
const MODES_CI_RE = new RegExp(
  `\\b(${MODE_TOKENS_CASE_INSENSITIVE.join("|")})\\b`,
  "gi",
);
const MODES_CS_RE = new RegExp(
  `\\b(${MODE_TOKENS_CASE_SENSITIVE.join("|")})\\b`,
  "g",
);

/** Best-effort mode extraction from the free-text info cell. */
function extractModes(info: string): string {
  const matches: { index: number; mode: string }[] = [];
  for (const match of info.matchAll(MODES_CI_RE)) {
    matches.push({ index: match.index ?? 0, mode: match[0].toUpperCase() });
  }
  for (const match of info.matchAll(MODES_CS_RE)) {
    matches.push({ index: match.index ?? 0, mode: match[0] });
  }
  matches.sort((a, b) => a.index - b.index);
  const found: string[] = [];
  for (const { mode } of matches) {
    if (!found.includes(mode)) found.push(mode);
  }
  return found.join(" ");
}

function firstTagContent(row: string, className: string): string | null {
  const match = new RegExp(
    `<td class="${className}"[^>]*>([\\s\\S]*?)</td>`,
    "i",
  ).exec(row);
  return match ? match[1] : null;
}

const ROW_RE = /<tr class="adxoitem"[^>]*>([\s\S]*?)<\/tr>/gi;
const DATE_CELL_RE = /<td class="date"[^>]*>([\s\S]*?)<\/td>/gi;
const CALL_SPAN_RE = /<span class="call"[^>]*>([\s\S]*?)<\/span>/i;

/** One table row as an entry, or null when it lacks a date, entity or call. */
function parseRow(row: string): DxpeditionEntry | null {
  const dateCells = [...row.matchAll(DATE_CELL_RE)];
  if (dateCells.length < 2) return null;

  const startDate = parseAdxoDate(dateCells[0][1]);
  const endDate = parseAdxoDate(dateCells[1][1]);
  if (!startDate || !endDate) return null;

  const entityRaw = firstTagContent(row, "cty");
  const entity = entityRaw ? stripTags(entityRaw) : "";
  if (!entity) return null;

  const callSpanMatch = CALL_SPAN_RE.exec(row);
  const callsign = callSpanMatch ? stripTags(callSpanMatch[1]) : "";
  if (!callsign) return null;

  const qslRaw = firstTagContent(row, "qsl");
  const qslInfo = qslRaw ? stripTags(qslRaw) : "";

  const infoRaw = firstTagContent(row, "info");
  const info = infoRaw ? stripTags(infoRaw) : "";

  return {
    callsign,
    entity,
    startDate,
    endDate,
    bands: extractBands(info),
    modes: extractModes(info),
    qslInfo,
    info,
    source: DXPEDITION_SOURCE,
  };
}

/**
 * Parses the ADXO HTML table into normalized entries, in page order, and
 * counts its rows. Malformed rows are skipped individually; a row is only
 * kept if it has both dates, an entity name, and a callsign. Bands/modes are
 * best-effort extractions from the free-text info cell since ADXO has no
 * dedicated columns for them.
 */
export function parseAdxoPage(html: string): AdxoPage {
  if (typeof html !== "string" || html.length === 0) {
    return { entries: [], rowCount: 0 };
  }

  const entries: DxpeditionEntry[] = [];
  let rowCount = 0;
  for (const rowMatch of html.matchAll(ROW_RE)) {
    rowCount += 1;
    try {
      const entry = parseRow(rowMatch[1]);
      if (entry) entries.push(entry);
    } catch {
      // Skip malformed rows rather than failing the whole page.
      continue;
    }
  }
  return { entries, rowCount };
}

/** The entries of `parseAdxoPage`, for callers that need no row count. */
export function parseAdxoHtml(html: string): DxpeditionEntry[] {
  return parseAdxoPage(html).entries;
}

/** Drops entries whose end date has already passed, sorts by start date. */
export function filterAndSortDxpeditions(
  entries: DxpeditionEntry[],
  todayIso: string,
): DxpeditionEntry[] {
  return entries
    .filter((entry) => entry.endDate >= todayIso)
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}

// ─── Fetch with capped body ──────────────────────────────────────────────────

class DxpeditionPageTooLargeError extends Error {}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) throw new DxpeditionPageTooLargeError();
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new DxpeditionPageTooLargeError();
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

/**
 * One read of the ADXO page. `unreachable`: no answer, or an HTTP error
 * (`httpStatus` says which, null when nothing answered). `too_large`: the
 * body passed 2 MiB.
 */
export async function fetchAdxoPage(
  userAgent: string,
): Promise<AdxoFetchResult> {
  try {
    const response = await fetch(ADXO_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { Accept: "text/html", "User-Agent": userAgent },
    });
    if (!response.ok) {
      return { status: "unreachable", httpStatus: response.status };
    }
    return { status: "ok", html: await readCapped(response) };
  } catch (error) {
    if (error instanceof DxpeditionPageTooLargeError) {
      return { status: "too_large" };
    }
    return { status: "unreachable", httpStatus: null };
  }
}

// ─── Lookup: is a callsign an announced operation on air? ────────────────────

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Midnight UTC of a real calendar date, or null. */
function utcDayStart(isoDate: string): number | null {
  const match = ISO_DATE_RE.exec(isoDate);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
    ? ms
    : null;
}

/**
 * An operation's active window in UTC ms, start inclusive and end exclusive:
 * NG3K publishes dates, not times, so it spans the whole UTC start day to the
 * end of the whole UTC end day (as src/lib/hamclock/schedule.ts reads it).
 * Null for a date that is not a real calendar date or an end before the start.
 */
export function dxpeditionActiveWindow(
  entry: Pick<DxpeditionEntry, "startDate" | "endDate">,
): { startMs: number; endMs: number } | null {
  const startMs = utcDayStart(entry.startDate);
  const endDayMs = utcDayStart(entry.endDate);
  if (startMs === null || endDayMs === null || endDayMs < startMs) return null;
  return { startMs, endMs: endDayMs + DAY_MS };
}

/**
 * Whether `callsign` is an operation in `dxpeditions` that is on air at `at`.
 * The listed call must equal one of the call's "/" parts, so "V51WH/P" and
 * "VP2V/K1ABC" match the listings V51WH and VP2V, while a listing that is a
 * bare prefix ("TF", "9H") never matches every station of that country
 * ("TF3ABC" is not TF). Case and surrounding space are ignored.
 * public.is_active_dxpedition applies the same rule to the stored rows.
 */
export function isActiveDxpedition(
  callsign: string,
  at: Date | number,
  dxpeditions: readonly Pick<
    DxpeditionEntry,
    "callsign" | "startDate" | "endDate"
  >[],
): boolean {
  const atMs = typeof at === "number" ? at : at.getTime();
  if (!Number.isFinite(atMs)) return false;
  const parts = new Set(
    callsign
      .trim()
      .toUpperCase()
      .split("/")
      .filter((part) => part !== ""),
  );
  if (parts.size === 0) return false;
  return dxpeditions.some((entry) => {
    if (!parts.has(entry.callsign.trim().toUpperCase())) return false;
    const window = dxpeditionActiveWindow(entry);
    return window !== null && atMs >= window.startMs && atMs < window.endMs;
  });
}
