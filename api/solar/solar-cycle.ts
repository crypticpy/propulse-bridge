import { adaptSolarCycle } from "../../src/lib/solar/solarCycleAdapter";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";
import type { SolarSourcePolicy } from "../../src/lib/solar/sourcePolicies";

export const config = { runtime: "edge" };

/** Rides with `policy.sourceUrl` (the observed file): one table needs both. */
const PREDICTED_URL =
  "https://services.swpc.noaa.gov/json/solar-cycle/predicted-solar-cycle.json";

async function loadSolarCycle(signal: AbortSignal, policy: SolarSourcePolicy) {
  // One table needs both files, so a failed file must stop the other. The
  // shared handler clears its deadline once it answers, so a request left
  // running here would have no timeout at all.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted) controller.abort();
  else signal.addEventListener("abort", abort, { once: true });
  const options = {
    signal: controller.signal,
    accept: "json",
    maxBytes: policy.maxUpstreamBytes,
  } as const;
  try {
    const [observed, predicted] = await Promise.all([
      fetchSolarUpstream(policy.sourceUrl, options),
      fetchSolarUpstream(PREDICTED_URL, options),
    ]);
    return { observed, predicted };
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export default createSolarHandler({
  sourceId: "noaa-solar-cycle",
  load: loadSolarCycle,
  adapt: (raw, policy) => adaptSolarCycle(raw, policy.maxRows),
});
