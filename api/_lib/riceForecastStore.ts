import { ANON_STATEMENT_TIMEOUT_MS } from "../../src/lib/postgrestTimeoutBudget.js";
import { SolarValidationError } from "../../src/lib/solar/normalization.js";
import type { SolarSourcePolicy } from "../../src/lib/solar/sourcePolicies.js";
import { SolarPayloadError, SolarUpstreamError } from "./solarHandler.js";
import { configuredStorage, readBoundedJson } from "./spotStore.js";

/**
 * #4044: the newest issue of every Rice forecast, read anonymously from
 * rice_geomag_forecasts_latest (supabase/migrations/20261010193000), never
 * from the table, which keeps every issue forever. One bounded GET: at most
 * the policy's row cap, at most its upstream byte budget, and given up 2 s
 * after the anon role's statement timeout would have cancelled the query,
 * well inside the handler's request deadline.
 */
const RICE_READ_TIMEOUT_MS = ANON_STATEMENT_TIMEOUT_MS + 2_000;

const VIEW = "rice_geomag_forecasts_latest";

export function riceForecastQuery(policy: SolarSourcePolicy): string {
  return new URLSearchParams({
    select: "issued_at,valid_at,index,cadence,model,value",
    order: "index.asc,cadence.asc,model.asc,valid_at.asc",
    limit: String(policy.maxRows),
  }).toString();
}

/** The view's rows as parsed JSON, for adaptRiceForecasts. */
export async function loadRiceForecasts(
  signal: AbortSignal,
  policy: SolarSourcePolicy,
): Promise<unknown> {
  const storage = configuredStorage();
  if (!storage)
    throw new Error("The Propulse forecast store is not configured");

  const controller = new AbortController();
  const relay = () => controller.abort();
  if (signal.aborted) relay();
  else signal.addEventListener("abort", relay, { once: true });
  const timeout = setTimeout(() => controller.abort(), RICE_READ_TIMEOUT_MS);
  try {
    const response = await fetch(
      `${storage.baseUrl}/rest/v1/${VIEW}?${riceForecastQuery(policy)}`,
      {
        signal: controller.signal,
        // The store never redirects. Vercel Edge's fetch refuses
        // `redirect: "error"`, so a 3xx comes back unfollowed and fails below.
        redirect: "manual",
        headers: {
          apikey: storage.anonKey,
          Authorization: `Bearer ${storage.anonKey}`,
          Accept: "application/json",
        },
      },
    );
    if (response.type === "opaqueredirect" || !response.ok) {
      await response.body?.cancel();
      throw new SolarUpstreamError(
        `The Propulse forecast store returned HTTP ${response.status}`,
        response.status,
      );
    }
    try {
      return await readBoundedJson(response, policy.maxUpstreamBytes);
    } catch (error) {
      if (error instanceof RangeError) {
        await response.body?.cancel().catch(() => undefined);
        throw new SolarPayloadError(
          `The forecast store's answer exceeds the ${policy.maxUpstreamBytes}-byte budget`,
          "PAYLOAD_TOO_LARGE",
        );
      }
      if (error instanceof SyntaxError) {
        throw new SolarValidationError(
          "The forecast store's answer is not JSON",
        );
      }
      throw error;
    }
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", relay);
  }
}
