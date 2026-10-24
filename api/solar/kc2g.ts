import { applyRateLimit } from "../_lib/rateLimit";
import { fetchSolarUpstream } from "../_lib/solarHandler";

export const config = { runtime: "edge" };

// Like the solar proxies: bounded upstream request, GET/OPTIONS, per-IP
// rate limit, shared caching and uncached errors. This route passes through
// the station JSON; it does not adapt observations into the solar/model ledger.
export default async function handler(request: Request): Promise<Response> {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    "Cache-Control": "no-store",
  };
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers });
  if (request.method !== "GET") {
    return new Response(
      JSON.stringify({ error: "Only GET and OPTIONS are supported" }),
      {
        status: 405,
        headers: { ...headers, Allow: "GET, OPTIONS" },
      },
    );
  }
  const limited = applyRateLimit(request, "solar/kc2g", 60, 60);
  if (limited) {
    for (const [key, value] of Object.entries(headers))
      limited.headers.set(key, value);
    return limited;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const stations = await fetchSolarUpstream(
      "https://prop.kc2g.com/api/stations.json",
      {
        signal: controller.signal,
        accept: "json",
        maxBytes: 1024 * 1024,
      },
    );
    if (!Array.isArray(stations))
      throw new Error("Invalid KC2G station response");
    return new Response(JSON.stringify(stations), {
      headers: {
        ...headers,
        "Cache-Control":
          "public, max-age=60, s-maxage=900, stale-while-revalidate=300",
      },
    });
  } catch {
    return new Response(
      JSON.stringify({ error: "KC2G stations unavailable" }),
      {
        status: 502,
        headers,
      },
    );
  } finally {
    clearTimeout(timeout);
  }
}
