import { adaptCme, type AdaptedProduct } from "../../src/lib/solar/adapters.js";
import { adaptCactusCmes } from "../../src/lib/solar/cactusCmeAdapter.js";
import type { CmeAnalysisPoint } from "../../src/lib/solar/dataTypes";
import { SolarValidationError } from "../../src/lib/solar/normalization.js";
import {
  CME_ANALYSIS_WINDOW_DAYS,
  type SolarSourcePolicy,
} from "../../src/lib/solar/sourcePolicies.js";
import {
  createSolarHandler,
  fetchSolarUpstream,
} from "../_lib/solarHandler.js";
import {
  isSolarMediaArchiveConfigured,
  readArchivedCmeSnapshot,
} from "../_lib/solarMediaArchive.js";

/*
 * A Node function, not Edge. CCMC answers Vercel's Edge egress with 403
 * Forbidden in every region tried (iad1, fra1, sfo1), while Node functions in
 * the same regions get the DONKI JSON (probed 2026-10-01). Node runs this file
 * unbundled under its ESM loader, so every relative import in its graph
 * carries its `.js` extension.
 */

const HOUR_MS = 60 * 60_000;
const CACTUS_CME_CATALOGUE = "https://www.sidc.be/cactus/out/cmecat.txt";

/**
 * CACTus is frozen, not quiet, once its newest processed LASCO frame is this
 * old. Near-real-time frames normally land within hours; SOHO downlink gaps
 * of up to a day happen. A quiet Sun still advances the frame times, so this
 * never mistakes "no CMEs" for a dead feed.
 */
const CACTUS_FROZEN_AFTER_MS = 48 * HOUR_MS;

const FALLBACK_WARNING =
  "NASA CCMC DONKI is unavailable; SIDC CACTus automated LASCO detections are shown. " +
  "They carry onset time and plane-of-sky speed only: no direction, cone half-angle, or analyst note.";

/** `YYYY-MM-DD HH:MM UTC` for an ISO instant. */
function utcMinute(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

type CmeProduct = AdaptedProduct<CmeAnalysisPoint[]>;

/**
 * One upstream of the CME product, tried in order: CCMC's DONKI-API first,
 * then the DONKI answer the Railway collector archived in Supabase (#2236)
 * while it is inside the hard TTL, then SIDC CACTus, which is independent of
 * CCMC. An archived DONKI analysis carries direction and cone half-angle that
 * a CACTus detection lacks, so it is the better answer while it lasts. Each
 * gets its own attempt deadline, so a stalled upstream still leaves time for
 * the next one: 3 s + 1.5 s + 5 s ends 0.5 s inside the policy's 10 s
 * request deadline, so CACTus is never cut short by it.
 */
interface CmeUpstream {
  id: "ccmc-donki" | "sidc-cactus" | "propulse-archive";
  provider: (policy: SolarSourcePolicy) => string;
  sourceUrl: (policy: SolarSourcePolicy) => string;
  attemptTimeoutMs: number;
  /** False when this deployment cannot reach the upstream at all; it is then not tried or logged. */
  configured?: () => boolean;
  /** What the client is told when this upstream serves because an earlier one was down. */
  fallbackWarning?: (adapted: CmeProduct) => string;
  /** Fetches and adapts; throws when the upstream is down, malformed, or frozen. */
  load: (signal: AbortSignal, policy: SolarSourcePolicy) => Promise<CmeProduct>;
}

function cmeDateRange(): { start: string; end: string } {
  const end = new Date();
  const start = new Date(
    end.getTime() - CME_ANALYSIS_WINDOW_DAYS * 24 * HOUR_MS,
  );
  const date = (value: Date) => value.toISOString().slice(0, 10);
  return { start: date(start), end: date(end) };
}

const CME_UPSTREAMS: readonly CmeUpstream[] = [
  {
    id: "ccmc-donki",
    provider: (policy) => policy.provider,
    sourceUrl: (policy) => policy.sourceUrl,
    attemptTimeoutMs: 3_000,
    load: async (signal, policy) => {
      const { start, end } = cmeDateRange();
      const raw = await fetchSolarUpstream(
        `${policy.sourceUrl}?startDate=${start}&endDate=${end}&mostAccurateOnly=true`,
        { signal, accept: "json", maxBytes: policy.maxUpstreamBytes },
      );
      return adaptCme(raw, policy.maxRows);
    },
  },
  {
    id: "propulse-archive",
    provider: (policy) => `${policy.provider} via Propulse archive`,
    sourceUrl: (policy) => policy.sourceUrl,
    attemptTimeoutMs: 1_500,
    configured: isSolarMediaArchiveConfigured,
    fallbackWarning: (adapted) =>
      "NASA CCMC DONKI is unavailable; these are the DONKI analyses " +
      `Propulse archived, as DONKI last sent them at ${utcMinute(adapted.fetchedAt ?? "")}.`,
    load: async (signal, policy) => {
      const read = await readArchivedCmeSnapshot(signal);
      if (!read.ok) throw new Error(`Propulse archive: ${read.message}`);
      // Aged by when DONKI last sent this answer, as a live answer is aged by
      // its fetch; one the client would call expired is not served.
      const ageMs = Date.now() - Date.parse(read.value.confirmedAt);
      if (ageMs >= policy.hardTtlMs) {
        throw new SolarValidationError(
          `Propulse archive's newest CME snapshot is ${Math.round(ageMs / HOUR_MS)} h old`,
          "timestamp",
        );
      }
      return {
        ...adaptCme(
          read.value.analyses,
          policy.maxRows,
          read.value.confirmedAt,
        ),
        fetchedAt: read.value.confirmedAt,
      };
    },
  },
  {
    id: "sidc-cactus",
    provider: () => "SIDC CACTus (SOHO/LASCO)",
    sourceUrl: () => CACTUS_CME_CATALOGUE,
    attemptTimeoutMs: 5_000,
    fallbackWarning: () => FALLBACK_WARNING,
    load: async (signal, policy) => {
      const text = await fetchSolarUpstream(CACTUS_CME_CATALOGUE, {
        signal,
        accept: "text",
        maxBytes: policy.maxUpstreamBytes,
      });
      const adapted = adaptCactusCmes(String(text), policy.maxRows);
      const ageMs = Date.now() - Date.parse(adapted.observedAt);
      if (ageMs > CACTUS_FROZEN_AFTER_MS) {
        throw new SolarValidationError(
          `CACTus catalogue is frozen: its newest LASCO frame is ${Math.round(ageMs / HOUR_MS)} h old`,
          "timestamp",
        );
      }
      return adapted;
    },
  },
];

async function withAttemptDeadline<T>(
  signal: AbortSignal,
  timeoutMs: number,
  attempt: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(signal.reason);
  if (signal.aborted) {
    forwardAbort();
  } else {
    signal.addEventListener("abort", forwardAbort, { once: true });
  }
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await attempt(controller.signal);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", forwardAbort);
  }
}

function failureReason(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 200);
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" ? name : "unknown failure";
}

/**
 * Serve the first upstream that answers with usable data. When every one is
 * down, the first upstream's error is the one reported; the client then keeps
 * its last good snapshot until the policy's hard TTL.
 */
async function loadFirstUsableUpstream(
  signal: AbortSignal,
  policy: SolarSourcePolicy,
): Promise<CmeProduct> {
  let firstError: unknown;
  const upstreams = CME_UPSTREAMS.filter(
    (upstream) => upstream.configured?.() ?? true,
  );
  for (const [index, upstream] of upstreams.entries()) {
    try {
      const adapted = await withAttemptDeadline(
        signal,
        upstream.attemptTimeoutMs,
        (attemptSignal) => upstream.load(attemptSignal, policy),
      );
      const fallback = index > 0;
      const warnings = [
        ...(adapted.warnings ?? []),
        ...(fallback && upstream.fallbackWarning
          ? [upstream.fallbackWarning(adapted)]
          : []),
      ];
      return {
        ...adapted,
        provider: upstream.provider(policy),
        sourceUrl: upstream.sourceUrl(policy),
        source: { id: upstream.id, fallback },
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      if (index === 0) firstError = error;
      const next = upstreams[index + 1];
      if (next) {
        console.warn(
          JSON.stringify({
            event: "solar_provider_fallback",
            sourceId: "nasa-cme",
            primary: upstream.id,
            fallback: next.id,
            reason: failureReason(error),
          }),
        );
      }
    }
  }
  throw firstError;
}

const handler = createSolarHandler({
  sourceId: "nasa-cme",
  load: loadFirstUsableUpstream,
  adapt: (raw) => raw as CmeProduct,
});

export default { fetch: handler };
