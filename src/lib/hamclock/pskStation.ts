/** PSK Reporter's documented query bounds (pskdev.html, #5537): six hours, 100 reports. */
export const PSK_STATION_WINDOW_MINUTES = 360;
export const PSK_STATION_ROW_LIMIT = 100;

/** A bounded, callsign-specific PSK Reporter snapshot, independent of the sampled global feed. */
export interface PskStationReport {
  senderCallsign: string;
  receiverCallsign: string;
  senderLocator: string | null;
  receiverLocator: string | null;
  frequencyHz: number;
  mode: string;
  snr: number | null;
  observedAt: number;
}

export interface PskStationSnapshot {
  callsign: string;
  reports: PskStationReport[];
  status: "ok" | "stale" | "unavailable";
  /** Last successful retrieval; an empty successful response still advances this. */
  fetchedAt: number | null;
  checkedAt: number;
  retryAt: number;
  /** The server's query window: `PSK_STATION_WINDOW_MINUTES` (1440 before #5537). */
  windowMinutes: number;
  limit: number;
  /** At the retained-row ceiling; upstream completeness is never guaranteed. */
  limited: boolean;
  discarded: number;
}

export function canonicalPskCallsign(value: string): string | null {
  const call = value.trim().toUpperCase();
  return call.length <= 32 && /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]+(?:\/[A-Z0-9]+)*$/.test(call)
    ? call
    : null;
}

/** Local age windows over the one snapshot; the longest is its whole window. */
export const PSK_WINDOWS = [15, 30, 60, PSK_STATION_WINDOW_MINUTES] as const;
export type PskWindowMinutes = typeof PSK_WINDOWS[number];
export type PskDirection = "of" | "by";

/** The shortest local window covering both `minutes` and `minMinutes`; past six hours, six hours. */
export function pskWindowCovering(minutes: PskWindowMinutes, minMinutes: number): PskWindowMinutes {
  const needed = Math.max(minutes, minMinutes);
  return PSK_WINDOWS.find(window => window >= needed) ?? PSK_WINDOWS[PSK_WINDOWS.length - 1];
}

/** OF = this station transmitted; BY = this station reported receiving. */
export function selectPskStationReports(
  snapshot: PskStationSnapshot | undefined,
  direction: PskDirection,
  minutes: PskWindowMinutes,
  now: number,
): PskStationReport[] {
  if (!snapshot) return [];
  return snapshot.reports.filter(report =>
    (direction === "of" ? report.senderCallsign : report.receiverCallsign) === snapshot.callsign &&
    report.observedAt >= now - minutes * 60_000 && report.observedAt <= now + 5_000,
  ).sort((a, b) => b.observedAt - a.observedAt);
}

/** How often the client asks for a fresh station snapshot. */
export const PSK_STATION_REFRESH_MS = 300_000;

/** A retry is permission to ask again, not an expiry. Judge the received
 * snapshot on the same two-refresh age window as the traffic grid (#1512). */
export function pskStationState(
  snapshot: PskStationSnapshot | undefined,
  now: number,
  snapshotAt = snapshot?.fetchedAt ?? snapshot?.checkedAt ?? 0,
): string {
  if (!snapshot || snapshot.status === "unavailable") return "UNAVAILABLE";
  return snapshot.status === "stale" || now - snapshotAt > 2 * PSK_STATION_REFRESH_MS ? "STALE" : "UPDATED";
}

/** A current PSK report's reading noun; callers handle feed conditions. */
export function pskReceptionVerdict(
  direction: PskDirection,
  rowCount: number,
): string {
  if (rowCount === 0) return "REPORTS";
  return direction === "of" ? "HEARING ME" : "HEARD BY ME";
}

const PSK_EMPTY: Record<string, { word: string; line: string }> = {
  UNAVAILABLE: { word: "FEED DOWN", line: "PSK Reporter did not answer. The wall asks again every 5 minutes." },
  STALE: { word: "FEED DOWN", line: "PSK Reporter did not answer. The wall asks again every 5 minutes." },
  LOADING: { word: "WAITING", line: "Asking PSK Reporter for reports." },
  "SET STATION CALL": { word: "CALLSIGN REQUIRED", line: "Set the station callsign in Settings to read who hears it." },
};
const PSK_EMPTY_WINDOW = { word: "NO REPORTS", line: "No loaded report falls in this window and band." };

/** What an empty reception list says for a feed state (`usePskStationData`'s
 * `state`): one word and one line, shared by the report and the rail tile
 * (#2224 item 18). An answered feed with nothing in the window reads NO
 * REPORTS. */
export function pskEmptyState(state: string): { word: string; line: string } {
  return PSK_EMPTY[state] ?? PSK_EMPTY_WINDOW;
}

/** NEWEST names an empty answered window NONE; before any answer it has no reading. */
export function pskNewestReception(
  newestAge: string | undefined,
  fetchedAt: number | null | undefined,
): string {
  return newestAge ?? (fetchedAt == null ? "--" : "NONE");
}
