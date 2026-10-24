import { adaptRiceForecasts } from "../../src/lib/solar/riceForecasts.js";
import { createSolarHandler } from "../_lib/solarHandler.js";
import { loadRiceForecasts } from "../_lib/riceForecastStore.js";

/*
 * #4044: Rice University Space Weather's newest Kp, Dst and AE forecasts and
 * Boyle index, as the collector's rice-forecasts job stored them. Read from
 * Propulse's own store, never from Rice, so the edge never waits on an
 * academic server.
 *
 * Node runtime, not edge: the store reader (spotStore) passes
 * `redirect: "error"`, which Vercel Edge's fetch refuses (#4149).
 */

const handler = createSolarHandler({
  sourceId: "rice-geomag-forecasts",
  load: (signal, policy) => loadRiceForecasts(signal, policy),
  adapt: (raw, policy) => adaptRiceForecasts(raw, policy),
});

export default { fetch: handler };
