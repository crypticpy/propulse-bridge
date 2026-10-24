import { adaptCmeArrivals } from "../../src/lib/solar/cmeArrivalsAdapter.js";
import { CME_ARRIVALS_WINDOW_DAYS } from "../../src/lib/solar/sourcePolicies.js";
import {
  createSolarHandler,
  fetchSolarUpstream,
} from "../_lib/solarHandler.js";

/*
 * P1b-0a (docs/designs/sun-3d/DESIGN.md §J7): each DONKI CME activity of the
 * last week with its most accurate analysis and that analysis's latest
 * WSA-Enlil run. Enlil runs exist only at CCMC, so there is no archive and no
 * fallback: when DONKI is down the client keeps its last answer to the hard
 * TTL.
 *
 * A Node function, not Edge, like `api/solar/cme.ts`: CCMC answers Vercel's
 * Edge egress with 403 Forbidden (probed 2026-10-01). Node runs this file
 * unbundled under its ESM loader, so every relative import in its graph
 * carries its `.js` extension.
 */

const DAY_MS = 24 * 60 * 60_000;

function windowQuery(): string {
  const end = new Date();
  const start = new Date(end.getTime() - CME_ARRIVALS_WINDOW_DAYS * DAY_MS);
  const date = (value: Date) => value.toISOString().slice(0, 10);
  return `startDate=${date(start)}&endDate=${date(end)}`;
}

const handler = createSolarHandler({
  sourceId: "nasa-cme-arrivals",
  load: (signal, policy) =>
    fetchSolarUpstream(`${policy.sourceUrl}?${windowQuery()}`, {
      signal,
      accept: "json",
      maxBytes: policy.maxUpstreamBytes,
    }),
  adapt: (raw, policy) => adaptCmeArrivals(raw, policy.maxRows),
});

export default { fetch: handler };
