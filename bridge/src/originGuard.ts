/**
 * Origin guard for the rig-control WebSocket (#5647).
 *
 * Browsers do not apply CORS to WebSockets. Binding to 127.0.0.1 keeps other
 * machines out, but any page the operator has open can still open
 * `ws://127.0.0.1:9867` and send frequency, mode and PTT. The browser always
 * sends the page's Origin on the upgrade and a page cannot forge it, so the
 * bridge admits only the origins that are ProPulse:
 *
 * - the hosted app (`PRODUCTION_ORIGINS`);
 * - the bridge's own static server, `http://<this machine>:<BRIDGE_STATIC_PORT>`
 *   on any name the Host guard accepts (loopback, propulse.local, the
 *   machine's own interface addresses);
 * - the Vite dev servers on loopback: the shared :5173 and the Superset
 *   workspace band 5200-5399 (`.superset/lib/ports.mjs`);
 * - whatever the operator lists in `BRIDGE_ALLOWED_ORIGINS` (comma separated),
 *   for a self-hosted build or the unpacked Chrome extension
 *   (`chrome-extension://<id>`).
 *
 * A missing Origin means a non-browser client. No native client of this
 * WebSocket exists today, so a missing Origin is refused too; the operator can
 * still admit one by adding its Origin header value to the list.
 *
 * The upgrade's Host header goes through the same DNS-rebinding guard as the
 * static server. A refused connection is closed with 1008 (policy violation),
 * which the app treats as fatal, and each refused Origin is logged once.
 */

import type { IncomingMessage } from "http";
import { isAllowedHost } from "./hostGuard.js";

/** The hosted app. `ALLOWED_ORIGIN` in api/_lib defaults to these. */
export const PRODUCTION_ORIGINS: readonly string[] = [
  "https://propulse.cloud",
  "https://propulse.vercel.app",
];

/** The shared Vite dev server port. */
export const DEV_PORT = 5173;
/** The Superset workspace dev/preview band (`.superset/lib/ports.mjs`). */
export const WORKSPACE_PORT_MIN = 5200;
export const WORKSPACE_PORT_MAX = 5399;

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Close code and reasons the app keys on (`useBridge`). */
export const REFUSED_CLOSE_CODE = 1008;
export const ORIGIN_REFUSED_REASON = "Origin not allowed";
export const HOST_REFUSED_REASON = "Host not allowed";

export interface OriginPolicy {
  /** Port of the bridge's own static server. */
  staticPort: number;
  /** Address the static server binds (its concrete address is allowed). */
  staticHost: string;
  /** Address the WebSocket server binds, for the Host guard. */
  wsHost: string;
  /** Operator-listed origins, normalized. */
  extraOrigins: ReadonlySet<string>;
}

/**
 * Normalize one origin the way a browser serializes it (lower-case scheme and
 * host, default port dropped, no path). Returns null for anything that is not
 * an origin.
 */
export function normalizeOrigin(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  // Extension origins serialize as "null" through URL#origin; build them by hand.
  if (
    url.protocol === "chrome-extension:" ||
    url.protocol === "moz-extension:"
  ) {
    return url.host ? `${url.protocol}//${url.host.toLowerCase()}` : null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.origin;
}

/** Parse `BRIDGE_ALLOWED_ORIGINS`; returns the origins and any rejected entries. */
export function parseAllowedOrigins(raw: string | undefined): {
  origins: Set<string>;
  invalid: string[];
} {
  const origins = new Set<string>();
  const invalid: string[] = [];
  for (const entry of (raw ?? "").split(",")) {
    if (!entry.trim()) continue;
    const origin = normalizeOrigin(entry);
    if (origin) origins.add(origin);
    else invalid.push(entry.trim());
  }
  return { origins, invalid };
}

/** True when `origin` (the raw header value) is a ProPulse origin. */
export function isAllowedOrigin(
  origin: string | undefined,
  policy: OriginPolicy,
): boolean {
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (policy.extraOrigins.has(normalized)) return true;
  if (PRODUCTION_ORIGINS.includes(normalized)) return true;

  const url = new URL(normalized);
  if (url.protocol !== "http:") return false;
  const port = Number(url.port || 80);

  if (port === policy.staticPort) {
    return isAllowedHost(url.host, policy.staticHost);
  }
  if (!LOOPBACK_NAMES.has(url.hostname)) return false;
  return (
    port === DEV_PORT ||
    (port >= WORKSPACE_PORT_MIN && port <= WORKSPACE_PORT_MAX)
  );
}

export type UpgradeVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: typeof ORIGIN_REFUSED_REASON | typeof HOST_REFUSED_REASON;
    };

/** Decide whether a WebSocket upgrade request may connect. */
export function checkUpgrade(
  request: Pick<IncomingMessage, "headers">,
  policy: OriginPolicy,
): UpgradeVerdict {
  if (!isAllowedHost(request.headers.host, policy.wsHost)) {
    return { ok: false, reason: HOST_REFUSED_REASON };
  }
  if (!isAllowedOrigin(request.headers.origin, policy)) {
    return { ok: false, reason: ORIGIN_REFUSED_REASON };
  }
  return { ok: true };
}

/** The policy for this process, from the bridge's config and environment. */
export function originPolicyFromEnv(
  env: NodeJS.ProcessEnv,
  ports: { staticPort: number; staticHost: string; wsHost: string },
): OriginPolicy & { invalid: string[] } {
  const { origins, invalid } = parseAllowedOrigins(env.BRIDGE_ALLOWED_ORIGINS);
  return { ...ports, extraOrigins: origins, invalid };
}

interface Closable {
  close(code: number, reason: string): void;
}

/**
 * Admit or refuse a fresh connection. Call first thing in the `connection`
 * handler: on refusal the socket is closed with 1008 before any handler is
 * attached, and the refused Origin (or Host) is logged once per value.
 */
export function createConnectionGate(
  policy: OriginPolicy,
  warn: (message: string, data: Record<string, unknown>) => void,
): (socket: Closable, request: Pick<IncomingMessage, "headers">) => boolean {
  const logged = new Set<string>();
  return (socket, request) => {
    const verdict = checkUpgrade(request, policy);
    if (verdict.ok) return true;
    const origin = request.headers.origin ?? "(none)";
    const host = request.headers.host ?? "(none)";
    const key = `${verdict.reason}|${origin}|${host}`;
    if (!logged.has(key)) {
      logged.add(key);
      warn("Refused WebSocket connection", {
        reason: verdict.reason,
        origin,
        host,
        hint:
          verdict.reason === ORIGIN_REFUSED_REASON
            ? "Add the origin to BRIDGE_ALLOWED_ORIGINS if this is your ProPulse page"
            : undefined,
      });
    }
    socket.close(REFUSED_CLOSE_CODE, verdict.reason);
    return false;
  };
}
