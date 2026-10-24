import { adaptSolarRegions } from "../../src/lib/solar/solarRegionsAdapter";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";

/*
 * #2854 (docs/designs/sun-3d/DESIGN.md §J7): NOAA SWPC's numbered active
 * regions, for the Solar Pulse region panel: number, position (rotated to
 * 24:00 UTC of the report day), area, McIntosh and Mount Wilson class, the
 * day's C/M/X event counts and SWPC's flare probabilities per region.
 *
 * On Vercel Edge, like the other SWPC routes: NOAA answers Edge egress.
 */

export const config = { runtime: "edge" };

export default createSolarHandler({
  sourceId: "swpc-solar-regions",
  load: (signal, policy) =>
    fetchSolarUpstream(policy.sourceUrl, {
      signal,
      accept: "json",
      maxBytes: policy.maxUpstreamBytes,
    }),
  adapt: (raw, policy) => adaptSolarRegions(raw, policy.maxRows),
});
