/**
 * ProPulse Bridge — DX Cluster Telnet Client
 *
 * Connects to DX Spider cluster nodes over telnet (net.Socket),
 * parses spot lines, deduplicates, and emits typed events.
 */

import { clusterObservationTime, clusterReportId } from "./clusterReportId.js";
import { TelnetLineReader } from "./telnetLines.js";
import { bandFromFreq } from "./bands.js";
import { Socket } from "node:net";
import type { ClusterSpot, ClusterStatus } from "./types.js";

// ============================================================================
// Well-Known DX Spider Nodes
// ============================================================================

export const WELL_KNOWN_NODES = [
  // The collector's telnet tier uses these two, in this order (#4031).
  { host: "hrd.wa9pie.net", port: 8000, name: "WA9PIE" },
  { host: "ve7cc.net", port: 23, name: "VE7CC CC Cluster" },
  // Each answered a probe on 2026-10-10. dxc.ve7cc.net:7300 and
  // dx.k3lr.com:7300 timed out, and spider.ham-radio.ch did not resolve.
  { host: "dxc.nc7j.com", port: 7373, name: "NC7J" },
  { host: "dx.k3lr.com", port: 23, name: "K3LR" },
] as const;

// ============================================================================
// Types
// ============================================================================

export interface ClusterEndpoint {
  host: string;
  port: number;
}

export interface DXClusterClientConfig {
  host: string;
  port: number;
  /**
   * Nodes to fail over to, in order, when `host:port` drops or refuses
   * (#4031). After the last one the client goes round to the first again.
   */
  fallbacks?: ClusterEndpoint[];
  callsign: string;
  password?: string;
  filters?: {
    bands?: number[];
    modes?: string[];
    minSNR?: number;
  };
}

type SpotHandler = (spot: ClusterSpot) => void;
type StatusHandler = (status: ClusterStatus) => void;
type ErrorHandler = (error: Error) => void;

// ============================================================================
// Spot Deduplication
// ============================================================================

interface DedupeEntry {
  hash: string;
  expiresAt: number;
}

const DEDUPE_WINDOW_MS = 60_000;

// ============================================================================
// DX Spider Line Parser
// ============================================================================

/**
 * Parse a DX Spider or CC Cluster spot line.
 *
 * Format:
 *   DX de W3LPL:     14074.0  JA1ABC       FT8 -10 dB 1234Z
 *   DX de W3LPL-2:    7012.5  K1ABC                        1234Z FM19
 *
 * Regex breakdown:
 *   DX de <spotter>[-<ssid>]:\s+<freq>\s+<dx>[\s+<comment>]\s+<time>Z[ <grid|state|zone>]
 *
 * The spotter may carry a node SSID ("-2", or "-#" for a skimmer), the
 * comment may be empty, and DXSpider's grid option and CC Cluster add one
 * token after the time: a 4-character grid, a US state or a zone (#4031).
 */
const DX_SPOT_REGEX =
  /^DX\s+de\s+([A-Z0-9/]+(?:-[A-Z0-9#]+)?):\s*([\d.]+)\s+([A-Z0-9/]+)(?:\s+(.*?))?\s+(\d{4})Z(?:\s+(?:[A-Z]{2}\d{2}|[A-Z]{2}|\d{1,2}))?\s*$/i;

/**
 * DXSpider and AR-Cluster ask "login: ", AR-Cluster also "Please enter your
 * call:". CC Cluster asks nothing (LOGIN_WAIT_MS).
 */
const LOGIN_PROMPT = /login:|call(?:sign)?:|please enter your call/i;

/**
 * VE7CC's CC Cluster sends no prompt: it reads the first line it gets as
 * the call (probe of 2026-10-10). A node that has not prompted this long
 * after the connect is sent the call anyway.
 */
export const LOGIN_WAIT_MS = 5_000;

export function parseSpotLine(line: string): ClusterSpot | null {
  const match = line.match(DX_SPOT_REGEX);
  if (!match) return null;

  const [, spotter, freqStr, dx, comment = "", timeStr] = match;

  const frequency = parseFloat(freqStr);
  if (isNaN(frequency)) return null;

  // Derive band from frequency (kHz)
  const band = frequencyToBand(frequency);

  // Try to extract mode from comment
  const mode = extractMode(comment);

  const spotTime = clusterObservationTime(timeStr);
  if (!spotTime) return null;

  return {
    id: clusterReportId("dxcluster", spotter, dx, frequency, spotTime),
    spotter,
    dx,
    frequency,
    mode,
    comment: comment.trim(),
    time: spotTime.toISOString(),
    band,
  };
}

function frequencyToBand(freqKHz: number): string | undefined {
  return bandFromFreq(freqKHz) ?? undefined;
}

function extractMode(comment: string): string | undefined {
  const upper = comment.toUpperCase();
  const modes = [
    "FT8",
    "FT4",
    "CW",
    "SSB",
    "RTTY",
    "PSK31",
    "JT65",
    "JT9",
    "MSK144",
    "JS8",
  ];
  for (const mode of modes) {
    if (upper.includes(mode)) return mode;
  }
  return undefined;
}

// ============================================================================
// DXClusterClient
// ============================================================================

export class DXClusterClient {
  private readonly config: DXClusterClientConfig;
  /** The configured node first, then its fallbacks. */
  private readonly nodes: ClusterEndpoint[];
  private nodeIndex = 0;
  private socket: Socket | null = null;
  /** Telnet commands, control bytes and the encoding (#4546). */
  private reader = new TelnetLineReader();
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalDisconnect = false;
  private loginComplete = false;
  private loginSent = false;
  private loginTimer: ReturnType<typeof setTimeout> | null = null;

  // Deduplication
  private readonly dedupeCache = new Map<string, DedupeEntry>();
  private dedupeCleanupTimer: ReturnType<typeof setInterval> | null = null;

  // Statistics
  private spotsReceived = 0;
  private lastSpotTime: string | undefined;

  // Event handlers
  private spotHandlers: SpotHandler[] = [];
  private statusHandlers: StatusHandler[] = [];
  private errorHandlers: ErrorHandler[] = [];

  constructor(config: DXClusterClientConfig) {
    this.config = config;
    this.nodes = [
      { host: config.host, port: config.port },
      ...(config.fallbacks ?? []),
    ];
  }

  // --------------------------------------------------------------------------
  // Event Registration
  // --------------------------------------------------------------------------

  onSpot(handler: SpotHandler): () => void {
    this.spotHandlers.push(handler);
    return () => {
      const idx = this.spotHandlers.indexOf(handler);
      if (idx >= 0) this.spotHandlers.splice(idx, 1);
    };
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.push(handler);
    return () => {
      const idx = this.statusHandlers.indexOf(handler);
      if (idx >= 0) this.statusHandlers.splice(idx, 1);
    };
  }

  onError(handler: ErrorHandler): () => void {
    this.errorHandlers.push(handler);
    return () => {
      const idx = this.errorHandlers.indexOf(handler);
      if (idx >= 0) this.errorHandlers.splice(idx, 1);
    };
  }

  // --------------------------------------------------------------------------
  // Connection
  // --------------------------------------------------------------------------

  connect(): void {
    this.intentionalDisconnect = false;
    this.reconnectAttempt = 0;
    this.nodeIndex = 0;
    this.startDedupeCleanup();
    this.doConnect();
  }

  disconnect(): void {
    this.intentionalDisconnect = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.dedupeCleanupTimer) {
      clearInterval(this.dedupeCleanupTimer);
      this.dedupeCleanupTimer = null;
    }

    this.clearLoginTimer();
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }

    this.loginComplete = false;
    this.loginSent = false;
    this.reader = new TelnetLineReader();
    this.dedupeCache.clear();

    this.emitStatus({
      connected: false,
      spotsReceived: this.spotsReceived,
      lastSpotTime: this.lastSpotTime,
    });
  }

  getStatus(): ClusterStatus {
    return {
      connected: this.socket !== null && this.loginComplete,
      node: this.nodeLabel(),
      spotsReceived: this.spotsReceived,
      lastSpotTime: this.lastSpotTime,
    };
  }

  // --------------------------------------------------------------------------
  // Internal Connection Logic
  // --------------------------------------------------------------------------

  /** The node in use (or being tried), as "host:port". */
  private nodeLabel(): string {
    const node = this.nodes[this.nodeIndex];
    return `${node.host}:${node.port}`;
  }

  private doConnect(): void {
    if (this.intentionalDisconnect) return;

    const node = this.nodes[this.nodeIndex];
    this.socket = new Socket();
    this.reader = new TelnetLineReader();
    this.loginComplete = false;
    this.loginSent = false;

    // Bytes, not text: the reader decodes each whole line (#4546).
    this.socket.setTimeout(300_000);

    this.socket.on("connect", () => {
      // Wait for the login prompt (the data handler finds it), and send the
      // call unasked to a node that never prompts. The backoff resets on a
      // login, not here: a node that accepts and then drops the session has
      // not let us in.
      this.clearLoginTimer();
      this.loginTimer = setTimeout(() => {
        this.loginTimer = null;
        if (!this.loginSent && !this.loginComplete) this.sendLogin();
      }, LOGIN_WAIT_MS);
    });

    this.socket.on("data", (data: Buffer | string) => {
      this.processData(data);
    });

    this.socket.on("timeout", () => {
      this.emitError(new Error("Connection timed out"));
      this.socket?.destroy();
    });

    this.socket.on("error", (err: Error) => {
      this.emitError(err);
    });

    this.socket.on("close", () => {
      this.clearLoginTimer();
      this.socket = null;
      this.loginComplete = false;

      this.emitStatus({
        connected: false,
        node: this.nodeLabel(),
        spotsReceived: this.spotsReceived,
        lastSpotTime: this.lastSpotTime,
      });

      if (!this.intentionalDisconnect) {
        this.scheduleReconnect();
      }
    });

    this.socket.connect(node.port, node.host);
  }

  private processData(data: Buffer | string): void {
    for (const trimmed of this.reader.push(data)) {
      if (!trimmed) continue;

      const spot = parseSpotLine(trimmed);

      // Handle login sequence; a spot line means the node has let us in,
      // whatever its greeting said.
      if (!this.loginComplete) {
        if (spot) {
          this.markLoggedIn();
        } else {
          this.handleLoginLine(trimmed);
          continue;
        }
      }

      if (spot) {
        this.handleSpot(spot);
      }
    }

    // A login prompt ends with no line end ("login: "), so it is still in
    // the partial line.
    if (
      !this.loginComplete &&
      !this.loginSent &&
      LOGIN_PROMPT.test(this.reader.partial())
    ) {
      this.sendLogin();
      this.reader.discardPartial();
    }
  }

  private sendLogin(): void {
    this.clearLoginTimer();
    this.loginSent = true;
    this.socket?.write(this.config.callsign + "\r\n");
  }

  private clearLoginTimer(): void {
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
  }

  private markLoggedIn(): void {
    this.loginComplete = true;
    this.reconnectAttempt = 0;

    this.emitStatus({
      connected: true,
      node: this.nodeLabel(),
      spotsReceived: this.spotsReceived,
      lastSpotTime: this.lastSpotTime,
    });
  }

  private handleLoginLine(line: string): void {
    const lower = line.toLowerCase();

    if (LOGIN_PROMPT.test(line)) {
      if (!this.loginSent) this.sendLogin();
      return;
    }

    if (lower.includes("password:") && this.config.password) {
      this.socket?.write(this.config.password + "\r\n");
      return;
    }

    // Detect successful connection — most clusters greet with the callsign
    // or send "Hello" / cluster name after login. Only once the call is
    // sent: a banner ahead of the prompt ("Welcome to VE7CC-1 ...") must not
    // stop the client from answering the prompt.
    if (
      this.loginSent &&
      (lower.includes("hello") ||
        lower.includes("welcome") ||
        lower.includes(this.config.callsign.toLowerCase()) ||
        lower.includes("dx spider"))
    ) {
      this.markLoggedIn();
    }
  }

  private handleSpot(spot: ClusterSpot): void {
    // Apply filters
    if (!this.passesFilters(spot)) return;

    // Deduplication
    const hash = spot.id;
    const now = Date.now();
    const existing = this.dedupeCache.get(hash);
    if (existing && existing.expiresAt > now) {
      return; // duplicate within the dedup window
    }
    this.dedupeCache.set(hash, { hash, expiresAt: now + DEDUPE_WINDOW_MS });

    this.spotsReceived++;
    this.lastSpotTime = spot.time;

    this.emitSpot(spot);
  }

  private passesFilters(spot: ClusterSpot): boolean {
    const filters = this.config.filters;
    if (!filters) return true;

    // Band filter: convert band string to approximate frequency range
    if (filters.bands && filters.bands.length > 0 && spot.band) {
      const bandNum = parseInt(spot.band, 10);
      if (!isNaN(bandNum) && !filters.bands.includes(bandNum)) {
        return false;
      }
    }

    // Mode filter
    if (filters.modes && filters.modes.length > 0 && spot.mode) {
      if (!filters.modes.includes(spot.mode.toUpperCase())) {
        return false;
      }
    }

    // SNR filter — extract from comment if present
    if (filters.minSNR !== undefined) {
      const snrMatch = spot.comment.match(/([+-]?\d+)\s*dB/i);
      if (snrMatch) {
        const snr = parseInt(snrMatch[1], 10);
        if (snr < filters.minSNR) return false;
      }
    }

    return true;
  }

  // --------------------------------------------------------------------------
  // Failover and Reconnection with Exponential Backoff
  // --------------------------------------------------------------------------

  /**
   * After a drop or a refusal the next node in the list is tried a second
   * later (#4031). Once every node has been tried, the client goes round to
   * the first again with exponential backoff, reset when a node lets it in.
   * With one node this is the plain reconnect it always was.
   */
  private scheduleReconnect(): void {
    if (this.intentionalDisconnect) return;

    const baseDelay = 1000;
    this.nodeIndex = (this.nodeIndex + 1) % this.nodes.length;
    let delay = baseDelay;
    if (this.nodeIndex === 0) {
      delay = Math.min(baseDelay * Math.pow(2, this.reconnectAttempt), 30_000);
      this.reconnectAttempt++;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.doConnect();
    }, delay);
  }

  // --------------------------------------------------------------------------
  // Deduplication Maintenance
  // --------------------------------------------------------------------------

  private startDedupeCleanup(): void {
    if (this.dedupeCleanupTimer) return;

    this.dedupeCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.dedupeCache) {
        if (entry.expiresAt <= now) {
          this.dedupeCache.delete(key);
        }
      }
    }, 30_000);
  }

  // --------------------------------------------------------------------------
  // Event Emission
  // --------------------------------------------------------------------------

  private emitSpot(spot: ClusterSpot): void {
    for (const handler of this.spotHandlers) {
      try {
        handler(spot);
      } catch {
        // Swallow handler errors to protect the client loop
      }
    }
  }

  private emitStatus(status: ClusterStatus): void {
    for (const handler of this.statusHandlers) {
      try {
        handler(status);
      } catch {
        // Swallow handler errors
      }
    }
  }

  private emitError(error: Error): void {
    for (const handler of this.errorHandlers) {
      try {
        handler(error);
      } catch {
        // Swallow handler errors
      }
    }
  }
}
