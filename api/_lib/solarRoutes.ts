import alerts from "../solar/alerts";
import activeRegions from "../solar/active-regions";
import animation from "../solar/animation";
import auroraEdge from "../solar/aurora-edge";
import auroraPower from "../solar/aurora-power";
import cme from "../solar/cme";
import cmeArrivals from "../solar/cme-arrivals";
import drap from "../solar/drap";
import dst from "../solar/dst";
import flareLocations from "../solar/flare-locations";
import fluxForecast from "../solar/flux-forecast";
import fluxOutlook from "../solar/flux-outlook";
import flux from "../solar/flux";
import frame from "../solar/frame";
import imageMeta from "../solar/image-meta";
import image from "../solar/image";
import kc2g from "../solar/kc2g";
import kIndex from "../solar/k-index";
import kpGfz from "../solar/kp-gfz";
import magnetometer from "../solar/magnetometer";
import magnetometer24h from "../solar/magnetometer-24h";
import probabilities from "../solar/probabilities";
import protons from "../solar/protons";
import riceForecasts from "../solar/rice-forecasts";
import scales from "../solar/scales";
import solarCycle from "../solar/solar-cycle";
import sun3dAgedFrame from "../solar/sun3d-aged-frame";
import sun3dFrame from "../solar/sun3d-frame";
import sun3dSuviFrame from "../solar/sun3d-suvi-frame";
import sunspots from "../solar/sunspots";
import tec from "../solar/tec";
import windMag from "../solar/wind-mag";
import windPlasma from "../solar/wind-plasma";
import xrayFlares from "../solar/xray-flares";
import xrayLatest from "../solar/xray-latest";
import xray from "../solar/xray";
import xray24h from "../solar/xray-24h";

export type EdgeHandler = (request: Request) => Promise<Response>;

/** Exact path map shared by local development and endpoint contract tests. */
export const SOLAR_ROUTES: Readonly<Record<string, EdgeHandler>> = {
  "/api/solar/active-regions": activeRegions,
  "/api/solar/alerts": alerts,
  "/api/solar/animation": animation,
  "/api/solar/aurora-edge": auroraEdge,
  "/api/solar/aurora-power": auroraPower,
  "/api/solar/cme": cme.fetch,
  "/api/solar/cme-arrivals": cmeArrivals.fetch,
  "/api/solar/drap": drap,
  "/api/solar/dst": dst,
  "/api/solar/flare-locations": flareLocations,
  "/api/solar/flux-forecast": fluxForecast,
  "/api/solar/flux-outlook": fluxOutlook,
  "/api/solar/flux": flux,
  "/api/solar/frame": frame,
  "/api/solar/image-meta": imageMeta,
  "/api/solar/image": image,
  "/api/solar/kc2g": kc2g,
  "/api/solar/k-index": kIndex,
  "/api/solar/kp-gfz": kpGfz,
  "/api/solar/magnetometer": magnetometer,
  "/api/solar/magnetometer-24h": magnetometer24h,
  "/api/solar/probabilities": probabilities,
  "/api/solar/protons": protons,
  "/api/solar/rice-forecasts": riceForecasts.fetch,
  "/api/solar/scales": scales,
  "/api/solar/solar-cycle": solarCycle,
  "/api/solar/sun3d-aged-frame": sun3dAgedFrame,
  "/api/solar/sun3d-frame": sun3dFrame.fetch,
  "/api/solar/sun3d-suvi-frame": sun3dSuviFrame,
  "/api/solar/sunspots": sunspots,
  "/api/solar/tec": tec,
  "/api/solar/wind-mag": windMag,
  "/api/solar/wind-plasma": windPlasma,
  "/api/solar/xray-flares": xrayFlares,
  "/api/solar/xray-latest": xrayLatest,
  "/api/solar/xray": xray,
  "/api/solar/xray-24h": xray24h,
};
