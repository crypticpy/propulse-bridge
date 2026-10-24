/** Immutable report identity shared by the browser adapters and telnet bridge.
 * Preserve portable suffixes: two feed callsigns are different report tuples.
 * JSON tuple encoding avoids delimiter collisions without probabilistic hashes.
 */
export function clusterReportId(
  source: "dxcluster",
  spotter: string,
  callsign: string,
  frequencyKHz: number,
  observedAt: Date,
): string {
  return `cluster:${JSON.stringify([
    source,
    spotter.trim().toUpperCase(),
    callsign.trim().toUpperCase(),
    frequencyKHz,
    observedAt.toISOString(),
  ])}`;
}

/** Infer the nearest previous/same/next UTC date for a feed's HHMM clock.
 * Only instants within one minute ahead of receipt are eligible: the feed
 * may be slightly ahead, but cannot move a report hours into the future.
 */
export function clusterObservationTime(
  clock: string,
  now = new Date(),
): Date | null {
  if (!/^\d{4}$/.test(clock)) return null;
  const hours = Number(clock.slice(0, 2));
  const minutes = Number(clock.slice(2));
  if (hours > 23 || minutes > 59) return null;
  const receivedAt = now.getTime();
  let nearest: Date | null = null;
  for (const dayOffset of [-1, 0, 1]) {
    const candidate = new Date(now);
    candidate.setUTCDate(candidate.getUTCDate() + dayOffset);
    candidate.setUTCHours(hours, minutes, 0, 0);
    if (candidate.getTime() > receivedAt + 60_000) continue;
    if (
      nearest === null ||
      Math.abs(candidate.getTime() - receivedAt) <
        Math.abs(nearest.getTime() - receivedAt)
    ) {
      nearest = candidate;
    }
  }
  return nearest;
}
