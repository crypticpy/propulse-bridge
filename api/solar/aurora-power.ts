import { adaptAuroraPower } from "../../src/lib/solar/auroraPowerAdapter";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";

/*
 * #2854 (docs/designs/sun-3d/DESIGN.md §J7): the OVATION nowcast's
 * hemispheric power, north and south in GW, from NOAA SWPC's tabular
 * product, for the Solar Pulse Earth panel. The same OVATION run
 * `/api/solar/aurora-edge` reads the oval edge from.
 *
 * On Vercel Edge, like `/api/solar/aurora-edge`: NOAA answers Edge egress.
 */

export const config = { runtime: "edge" };

export default createSolarHandler({
  sourceId: "swpc-aurora-power",
  load: (signal, policy) =>
    fetchSolarUpstream(policy.sourceUrl, {
      signal,
      accept: "text",
      maxBytes: policy.maxUpstreamBytes,
    }),
  adapt: (raw) => adaptAuroraPower(raw),
});
