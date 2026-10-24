import { adaptFlareLocations } from "../../src/lib/solar/flareLocationsAdapter";
import {
  getSolarSourcePolicy,
  type SolarSourcePolicy,
} from "../../src/lib/solar/sourcePolicies";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";

/*
 * P2-0 (docs/designs/sun-3d/DESIGN.md §F4 row 13, §J7): GOES flares of the
 * last 48 h with the SUVI position of each flare site, for the Solar Pulse
 * flare ring and its label. SUVI's list (the policy's sourceUrl) has the
 * position but no class; the XRS list `/api/solar/xray-flares` reads has the
 * class and timing but no position, so both are read and joined. Both are
 * required: with SUVI down, every flare would read as unlocated. SWPC's
 * edited events list gives each flare its region (#2854); it is optional,
 * so with it down the flares are served with no region and a warning.
 *
 * On Vercel Edge, like `/api/solar/xray-flares`: NOAA answers Edge egress.
 */

export const config = { runtime: "edge" };

const XRS_FLARES_URL = getSolarSourcePolicy("swpc-xray-flares-7d").sourceUrl;
const SWPC_EVENTS_URL =
  "https://services.swpc.noaa.gov/json/edited_events.json";
/**
 * The optional event list gets half the request deadline, so a slow answer
 * costs the regions, never the flares.
 */
const EVENTS_DEADLINE_SHARE = 0.5;
/**
 * The event list holds 30 days of every event type: 320 kB (567 rows) when
 * recorded on a quiet week (3 Oct 2026). A busy month runs several times
 * that, past the 1 MB each flare list is allowed.
 */
const EVENTS_MAX_BYTES = 4_000_000;

async function loadFlareLists(signal: AbortSignal, policy: SolarSourcePolicy) {
  // The answer needs both lists, so a failed list must stop the other, as
  // `solar-cycle.ts` does. The shared handler clears its deadline once it
  // answers, so a request left running here would have no timeout at all.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", abort, { once: true });
  const options = {
    signal: controller.signal,
    accept: "json",
    maxBytes: policy.maxUpstreamBytes,
  } as const;
  const eventsController = new AbortController();
  const abortEvents = () => eventsController.abort();
  if (controller.signal.aborted) eventsController.abort();
  else controller.signal.addEventListener("abort", abortEvents, { once: true });
  const eventsTimeout = setTimeout(
    abortEvents,
    policy.requestDeadlineMs * EVENTS_DEADLINE_SHARE,
  );
  try {
    const [xrayFlares, suviFlares, events] = await Promise.all([
      fetchSolarUpstream(XRS_FLARES_URL, options),
      fetchSolarUpstream(policy.sourceUrl, options),
      // Optional: a failed event list leaves the regions null, and the
      // adapter's warning says why.
      fetchSolarUpstream(SWPC_EVENTS_URL, {
        ...options,
        signal: eventsController.signal,
        maxBytes: EVENTS_MAX_BYTES,
      }).catch(() => undefined),
    ]);
    return { xrayFlares, suviFlares, events };
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(eventsTimeout);
    controller.signal.removeEventListener("abort", abortEvents);
    signal.removeEventListener("abort", abort);
  }
}

export default createSolarHandler({
  sourceId: "swpc-flare-locations",
  load: loadFlareLists,
  adapt: (raw, policy) => adaptFlareLocations(raw, policy.maxRows),
});
