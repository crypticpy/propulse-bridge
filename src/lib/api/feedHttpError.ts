/**
 * A feed request that got no usable answer (#1952).
 *
 * The fetchers throw this instead of returning an empty list, so React Query
 * records a failure and the hooks' `feedState` reads it as down. An empty
 * list stays the answer only when the feed really answered with nothing.
 */
export class FeedHttpError extends Error {
  /** Which feed, in words, e.g. "River gauges". */
  readonly feed: string;
  /** The HTTP status the answer came with (200 for an "unavailable" body). */
  readonly status: number;

  constructor(feed: string, status: number, detail?: string) {
    super(`${feed} feed ${detail ?? `returned HTTP ${status}`}`);
    this.name = "FeedHttpError";
    this.feed = feed;
    this.status = status;
  }
}

/** Throws a `FeedHttpError` for any non-OK status. */
export function assertFeedOk(response: Response, feed: string): void {
  if (!response.ok) throw new FeedHttpError(feed, response.status);
}
