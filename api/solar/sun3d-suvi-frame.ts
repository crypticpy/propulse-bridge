import {
  SOLAR_IMAGE_PRODUCTS,
  type SolarFrameManifest,
} from "../../src/lib/solar/mediaProducts";
import { SolarValidationError } from "../../src/lib/solar/normalization";
import {
  adaptSun3dSuviFrame,
  type Sun3dSuviFrameRow,
} from "../../src/lib/solar/sun3dSuviFrameAdapter";
import { findNewestFrame } from "../_lib/handlers/solarImageArchive";
import {
  SolarPayloadError,
  SolarUpstreamError,
  createSolarHandler,
} from "../_lib/solarHandler";

/*
 * P1c (docs/designs/sun-3d/DESIGN.md §C4 "SUVI 195 · standby", §J7): SWPC's
 * newest GOES SUVI 195 Å composite, the 3D Sun's standby image while SDO's
 * frames are unavailable, with where the disk sits in it and the Sun's B0
 * and L0. Only the manifest is read here, through the reader the image route
 * uses for AIA 193's SUVI backup; the image route reads the frame's bytes
 * when the URL is asked for, as a named frame of that same upstream, and
 * both bound the frame by AIA 193's 24 h hard TTL.
 *
 * Its own route rather than a `?product=` of `/api/solar/sun3d-frame`: that
 * one is a Node function reading the Propulse archive, while this one reads
 * NOAA, which answers Edge egress (api/solar/flare-locations.ts), and the
 * manifest reader is an Edge module.
 */

export const config = { runtime: "edge" };

const USER_AGENT = "Propulse/2.0 (Solar Weather; contact via propulse.app)";

/** AIA 193's SUVI 195 Å backup upstream: its manifest is read, never copied. */
function suvi195Manifest(): SolarFrameManifest {
  for (const upstream of SOLAR_IMAGE_PRODUCTS["aia-193"].upstreams) {
    if ("newestIn" in upstream && upstream.newestIn.kind === "swpc-suvi") {
      return upstream.newestIn;
    }
  }
  throw new Error("AIA 193 lists no GOES SUVI upstream");
}

async function loadNewestSuviFrame(
  signal: AbortSignal,
): Promise<Sun3dSuviFrameRow> {
  const read = await findNewestFrame(suvi195Manifest(), signal, USER_AGENT);
  if (read.ok) return { file: read.frame.id, observedMs: read.observedMs };
  switch (read.outcome) {
    case "manifest-http-error":
    case "listing-http-error":
      throw new SolarUpstreamError(read.message, read.upstreamStatus ?? 502);
    case "manifest-too-large":
    case "listing-too-large":
      throw new SolarPayloadError(read.message, "PAYLOAD_TOO_LARGE");
    case "manifest-wrong-content-type":
    case "listing-wrong-content-type":
      throw new SolarPayloadError(read.message, "WRONG_CONTENT_TYPE");
    case "manifest-empty":
    case "listing-empty":
      throw new SolarValidationError(read.message, "empty");
    default:
      // A manifest that is not a JSON list, or not JSON at all.
      throw new SolarValidationError(read.message);
  }
}

export default createSolarHandler({
  sourceId: "goes-suvi-sun3d-frame",
  load: (signal) => loadNewestSuviFrame(signal),
  adapt: (input, policy) => adaptSun3dSuviFrame(input, policy.hardTtlMs),
});
