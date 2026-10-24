import {
  adaptGfzIndices,
  buildGfzIndexRequests,
} from "../../src/lib/solar/gfzIndices";
import { createSolarHandler, fetchSolarUpstream } from "../_lib/solarHandler";

export const config = { runtime: "edge" };

export default createSolarHandler({
  sourceId: "gfz-kp",
  load: async (signal, policy) => {
    const requests = buildGfzIndexRequests(Date.now());
    const [kp, ap, hp60] = await Promise.allSettled(
      requests.map((url) =>
        fetchSolarUpstream(url, {
          signal,
          accept: "json",
          maxBytes: policy.maxUpstreamBytes,
        }),
      ),
    );
    if (kp.status === "rejected") throw kp.reason;
    const missing: string[] = [];
    if (ap.status === "rejected") missing.push("Ap");
    if (hp60.status === "rejected") missing.push("Hp60");
    return {
      kp: kp.value,
      ap: ap.status === "fulfilled" ? ap.value : null,
      hp60: hp60.status === "fulfilled" ? hp60.value : null,
      missing,
    };
  },
  adapt: (raw) => adaptGfzIndices(raw),
});
