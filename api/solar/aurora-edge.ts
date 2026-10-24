import { adaptOvationEdge } from "../../src/lib/solar/ovationEdgeAdapter";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";

/*
 * P1b-0b (docs/designs/sun-3d/DESIGN.md §J7): the aurora oval's equatorward
 * edge in each hemisphere, in geomagnetic latitude, from NOAA SWPC's OVATION
 * grid, for the Solar Pulse panel's row 4. `/api/aurora` still passes the
 * whole grid through for the globe; it has no source policy.
 *
 * On Vercel Edge, like `/api/aurora` and the other SWPC routes: NOAA answers
 * Edge egress.
 */

export const config = { runtime: "edge" };

export default createSolarHandler({
  sourceId: "noaa-ovation-edge",
  load: (signal, policy) =>
    fetchSolarUpstream(policy.sourceUrl, {
      signal,
      accept: "json",
      maxBytes: policy.maxUpstreamBytes,
    }),
  adapt: (raw) => adaptOvationEdge(raw),
});
