/**
 * ProPulse Bridge — CAT (Computer Aided Transceiver) Control
 *
 * Supports two backends:
 *   1. Hamlib rigctld  — TCP text protocol on port 4532
 *   2. Flrig           — XML-RPC over HTTP on port 12345
 *
 * Auto-detects which backend is available at startup, then polls
 * the rig at 200 ms intervals for status updates.
 */

import { Socket } from "node:net";
import { request as httpRequest } from "node:http";
import type { RigStatus } from "./types.js";
import { IcomSerialBackend, type IcomSerialConfig } from "./icomSerial.js";
import { IcomNetworkBackend, type IcomNetworkConfig } from "./icomNetwork.js";
import type { CivSpectrumLine } from "./civ.js";
import { bandFromHz, BandTracker, type BandChange } from "./bands.js";

// ============================================================================
// Types
// ============================================================================

export type RigBackend =
  | "hamlib"
  | "flrig"
  | "icom-serial"
  | "icom-network"
  | "none";

export interface RigControllerConfig {
  /** Hamlib rigctld host (default 127.0.0.1) */
  hamlibHost?: string;
  /** Hamlib rigctld port (default 4532; set 4533 explicitly for a WFView listener) */
  hamlibPort?: number;
  /** Flrig host (default 127.0.0.1) */
  flrigHost?: string;
  /** Flrig port (default 12345) */
  flrigPort?: number;
  /** Polling interval in ms (default 200) */
  pollInterval?: number;
  /** ICOM direct serial CI-V configuration */
  icomSerial?: IcomSerialConfig;
  /** ICOM network (RS-BA1 UDP) configuration */
  icomNetwork?: IcomNetworkConfig;
}

type RigStatusHandler = (status: RigStatus) => void;
type RigErrorHandler = (error: Error) => void;

/** A status with the band its frequency is on (null: out of band). */
function withBand(status: RigStatus): RigStatus {
  if (typeof status.frequency !== "number") return { ...status };
  return { ...status, band: bandFromHz(status.frequency) };
}

/**
 * Read the tuner abilities out of a rigctld `\dump_caps`: the TUNER function
 * (on/off) and the TUNE VFO operation (start a tune).
 */
export function parseTunerCaps(dump: string): {
  tunerFunc: boolean;
  tuneOp: boolean;
} {
  const words = (label: string): string[] =>
    new RegExp(`^${label}:(.*)$`, "m").exec(dump)?.[1].trim().split(/\s+/) ??
    [];
  return {
    tunerFunc: words("Set functions").includes("TUNER"),
    tuneOp: words("VFO Ops").includes("TUNE"),
  };
}

export type TuneAction = "start" | "on" | "off";
export type TunerState = "off" | "on" | "tuning";

export interface TuneResult {
  action: TuneAction;
  /**
   * done: the radio reported the tune finished (or the on/off took effect);
   * started: the radio took the command but cannot report the end (Hamlib);
   * timeout: still tuning when the bridge stopped waiting.
   */
  result: "done" | "started" | "timeout";
  /** The tuner's state afterwards; null when the radio cannot report it. */
  tuner: TunerState | null;
}

/** How long a tune may run before the bridge stops waiting for it. */
export const TUNE_TIMEOUT_MS = 20_000;
/** How often a CI-V radio is asked whether it is still tuning. */
export const TUNE_POLL_MS = 250;

/** Hamlib: read the tuner on the first poll and then every this many (#5465). */
export const HAMLIB_TUNER_POLL_EVERY = 5;

/** The tuner half of a CI-V session (CivSession, or an Icom backend over one). */
export interface CivTuner {
  setTuner(action: "off" | "on" | "tune"): Promise<void>;
  getTuner(): Promise<TunerState | null>;
}

/**
 * Drive a CI-V radio's tuner. A tune (`1C 01 02`) reads back 0x02 while the
 * radio works and its final state when it is done, so the bridge can report
 * the end; it stops waiting after `timeoutMs`.
 */
export async function runCivTune(
  civ: CivTuner,
  action: TuneAction,
  timeoutMs: number,
  pollMs: number,
  onState: (state: TunerState) => void,
): Promise<TuneResult> {
  await civ.setTuner(action === "start" ? "tune" : action);
  if (action !== "start") {
    onState(action);
    return { action, result: "done", tuner: action };
  }
  onState("tuning");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    const state = await civ.getTuner();
    if (state && state !== "tuning") {
      onState(state);
      return { action, result: "done", tuner: state };
    }
    if (Date.now() >= deadline) {
      return { action, result: "timeout", tuner: "tuning" };
    }
  }
}

// ============================================================================
// Input Sanitization & Response Parsing
// ============================================================================

/**
 * Strip control characters from a string before sending to rigctld.
 * Prevents command injection via newline (\n, \r) or other control chars.
 */
function sanitizeCommandParam(param: string): string {
  let sanitized = "";
  for (const ch of param) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f) {
      sanitized += ch;
    }
  }
  return sanitized.trim();
}

/**
 * Parse a rigctld numeric response, detecting error codes.
 * rigctld returns "RPRT <code>" for errors (code < 0 = error).
 * Throws on any non-numeric or error response instead of returning NaN.
 */
function parseRigctldNumber(resp: string, label: string): number {
  const trimmed = resp.trim();
  if (trimmed.startsWith("RPRT")) {
    const code = parseInt(trimmed.split(/\s+/)[1] ?? "", 10);
    throw new Error(`rigctld ${label} error: RPRT ${isNaN(code) ? "?" : code}`);
  }
  const n = parseInt(trimmed, 10);
  if (isNaN(n)) {
    throw new Error(
      `rigctld ${label}: invalid response ${JSON.stringify(trimmed)}`,
    );
  }
  return n;
}

/**
 * True when rigctld says the rig cannot answer this query at all:
 * RPRT -4 (RIG_ENIMPL, not implemented) or RPRT -11 (RIG_ENAVAIL, feature
 * not available). That is a property of the rig and its rigctld setup, not
 * a lost connection; `t` answers -11 whenever rigctld runs without -P.
 */
export function isRigctldUnsupported(err: unknown): boolean {
  return err instanceof Error && /\bRPRT -(4|11)\b/.test(err.message);
}

// ============================================================================
// Hamlib rigctld Backend
// ============================================================================

class HamlibBackend {
  private socket: Socket | null = null;
  private readonly host: string;
  private readonly port: number;
  private responseBuffer = "";
  private pendingLines: string[] = [];
  private pendingExpectedLines = 1;
  private pendingResolve: ((value: string) => void) | null = null;
  private pendingReject: ((reason: Error) => void) | null = null;
  private commandTimeout: ReturnType<typeof setTimeout> | null = null;
  /** Tail of the command queue: rigctld answers one command at a time. */
  private commandQueue: Promise<unknown> = Promise.resolve();
  private tunerCaps: { tunerFunc: boolean; tuneOp: boolean } | null = null;
  /** True until connect() and again after disconnect(): no lazy reconnect. */
  private closed = true;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  /** Attempt to connect and verify the backend is available */
  async probe(): Promise<boolean> {
    try {
      await this.connect();
      const resp = await this.sendCommand("f");
      const freq = parseRigctldNumber(resp, "probe");
      // Frequency 0 means no radio attached or uninitialized state
      return freq > 0;
    } catch {
      this.disconnect();
      return false;
    }
  }

  async connect(): Promise<void> {
    if (this.socket) return;
    this.closed = false;

    return new Promise<void>((resolve, reject) => {
      const sock = new Socket();
      sock.setEncoding("utf-8");
      sock.setTimeout(5000);
      let connected = false;

      sock.on("connect", () => {
        // disconnect() while this socket was connecting (#5270).
        if (this.closed) {
          sock.removeAllListeners();
          sock.destroy();
          reject(new Error("Hamlib disconnected"));
          return;
        }
        connected = true;
        this.socket = sock;
        resolve();
      });

      sock.on("data", (data: string) => {
        this.responseBuffer += data;

        if (!this.pendingResolve) {
          return;
        }

        // rigctld responses are newline-delimited text lines.
        let newlineIndex = this.responseBuffer.indexOf("\n");
        while (newlineIndex >= 0) {
          const line = this.responseBuffer.slice(0, newlineIndex).trimEnd();
          this.responseBuffer = this.responseBuffer.slice(newlineIndex + 1);
          this.pendingLines.push(line);

          // An RPRT line is a complete reply, even for a multi-line query.
          if (
            this.pendingLines.length >= this.pendingExpectedLines ||
            line.startsWith("RPRT")
          ) {
            const response = this.pendingLines.join("\n").trim();
            this.pendingLines = [];
            this.pendingExpectedLines = 1;
            this.responseBuffer = "";

            if (this.commandTimeout) {
              clearTimeout(this.commandTimeout);
              this.commandTimeout = null;
            }
            const resolver = this.pendingResolve;
            this.pendingResolve = null;
            this.pendingReject = null;
            resolver(response);
            return;
          }

          newlineIndex = this.responseBuffer.indexOf("\n");
        }
      });

      sock.on("error", (err: Error) => {
        if (this.pendingReject) {
          const rejector = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          rejector(err);
        }
        // Only reject the connect promise if we haven't connected yet.
        // Post-connect socket errors are handled by pendingReject above.
        if (!connected) {
          reject(err);
        }
      });

      sock.on("timeout", () => {
        sock.destroy();
        reject(new Error("Hamlib connection timed out"));
      });

      sock.on("close", () => {
        if (this.socket !== sock && connected) return;
        this.socket = null;
        if (this.pendingReject) {
          const rejector = this.pendingReject;
          this.pendingResolve = null;
          this.pendingReject = null;
          this.pendingLines = [];
          this.pendingExpectedLines = 1;
          rejector(new Error("Hamlib connection closed"));
        }
        this.responseBuffer = "";
      });

      sock.connect(this.port, this.host);
    });
  }

  disconnect(): void {
    this.closed = true;
    this.dropSocket();
  }

  /**
   * Destroy the socket and forget any reply in progress. The next command
   * opens a fresh socket unless disconnect() was called.
   */
  private dropSocket(): void {
    if (this.commandTimeout) {
      clearTimeout(this.commandTimeout);
      this.commandTimeout = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
    this.responseBuffer = "";
    this.pendingLines = [];
    this.pendingExpectedLines = 1;
    const rejector = this.pendingReject;
    this.pendingResolve = null;
    this.pendingReject = null;
    // A command still waiting would otherwise never settle.
    rejector?.(new Error("Hamlib disconnected"));
  }

  get isConnected(): boolean {
    return this.socket !== null;
  }

  /**
   * Send a rigctld command and wait for the response line(s). Commands are
   * queued, so a set issued while a poll query is outstanding waits its turn.
   */
  sendCommand(cmd: string, expectedLines = 1): Promise<string> {
    const result = this.commandQueue.then(() =>
      this.sendNow(cmd, expectedLines),
    );
    this.commandQueue = result.catch(() => undefined);
    return result;
  }

  private async sendNow(cmd: string, expectedLines: number): Promise<string> {
    // After a timeout the socket was dropped; open a fresh one.
    if (!this.socket && !this.closed) await this.connect();
    return new Promise<string>((resolve, reject) => {
      if (!this.socket) {
        reject(new Error("Hamlib not connected"));
        return;
      }

      this.pendingResolve = resolve;
      this.pendingReject = reject;
      // Clear response buffer: any data received between commands is
      // unsolicited rigctld output and must not be part of the new response.
      this.responseBuffer = "";
      this.pendingLines = [];
      this.pendingExpectedLines = Math.max(1, Math.floor(expectedLines));

      this.commandTimeout = setTimeout(() => {
        this.commandTimeout = null;
        const rejector = this.pendingReject;
        this.pendingResolve = null;
        this.pendingReject = null;
        // rigctld may still answer this command. On the same socket that
        // answer would be read as the reply to the next one (#5166), so the
        // socket goes and the next command opens a new one.
        this.dropSocket();
        rejector?.(new Error("Hamlib command timed out"));
      }, 3000);

      this.socket.write(cmd + "\n");
    });
  }

  async getFrequency(): Promise<number> {
    const resp = await this.sendCommand("f");
    return parseRigctldNumber(resp, "getFrequency");
  }

  async getMode(): Promise<{ mode: string; passband: number }> {
    const resp = await this.sendCommand("m", 2);
    const lines = resp.trim().split("\n");
    const mode = lines[0]?.trim();
    if (!mode || mode.startsWith("RPRT")) {
      throw new Error(
        `rigctld getMode: invalid response ${JSON.stringify(resp)}`,
      );
    }
    const passband = lines[1] ? parseInt(lines[1].trim(), 10) : 0;
    return { mode, passband: isNaN(passband) ? 0 : passband };
  }

  async getPTT(): Promise<boolean> {
    const resp = await this.sendCommand("t");
    const val = parseRigctldNumber(resp, "getPTT");
    return val !== 0;
  }

  async getSMeter(): Promise<number> {
    const resp = await this.sendCommand("l STRENGTH");
    const raw = parseRigctldNumber(resp, "getSMeter");
    // Hamlib `l STRENGTH` returns dB relative to S9 (S9 = 0, S8 = -6, S1 = -48,
    // S9+10 = +10, etc.). Convert to absolute dBm where S9 = -73 dBm.
    return raw - 73;
  }

  /**
   * Send a set command and fail on the radio's refusal. rigctld answers a
   * set with "RPRT 0", or "RPRT -n" when the radio did not take it (-5: no
   * answer from the radio). That used to count as success, so a PTT off
   * the radio never got was reported as done and never retried (#5164).
   */
  async sendSet(cmd: string): Promise<void> {
    const resp = (await this.sendCommand(cmd)).trim();
    const match = /^RPRT\s+(-?\d+)/.exec(resp);
    if (match && Number(match[1]) !== 0) {
      throw new Error(`rigctld ${cmd.split(" ")[0]} error: RPRT ${match[1]}`);
    }
  }

  async setFrequency(hz: number): Promise<void> {
    if (!Number.isFinite(hz) || hz < 0) {
      throw new Error(`Invalid frequency: ${hz}`);
    }
    await this.sendSet(`F ${Math.round(hz)}`);
  }

  async setMode(mode: string, passband = 0): Promise<void> {
    const safe = sanitizeCommandParam(mode);
    if (!safe) {
      throw new Error("Mode string is empty after sanitization");
    }
    await this.sendSet(`M ${safe} ${passband}`);
  }

  async setPTT(on: boolean): Promise<void> {
    await this.sendSet(`T ${on ? 1 : 0}`);
  }

  async setFunc(func: string, on: boolean): Promise<void> {
    const safe = sanitizeCommandParam(func);
    await this.sendSet(`U ${safe} ${on ? 1 : 0}`);
  }

  async setLevel(level: string, value: number): Promise<void> {
    const safe = sanitizeCommandParam(level);
    await this.sendSet(`L ${safe} ${value}`);
  }

  async getLevel(level: string): Promise<number> {
    const safe = sanitizeCommandParam(level);
    const resp = await this.sendCommand(`l ${safe}`);
    return parseRigctldNumber(resp, `getLevel(${level})`);
  }

  async getFunc(func: string): Promise<boolean> {
    const safe = sanitizeCommandParam(func);
    const resp = await this.sendCommand(`u ${safe}`);
    return parseRigctldNumber(resp, `getFunc(${func})`) !== 0;
  }

  async setAntenna(ant: number): Promise<void> {
    await this.sendSet(`Y ${ant}`);
  }

  /** Run a VFO operation such as TUNE (`G TUNE`). */
  async vfoOp(op: string): Promise<void> {
    const safe = sanitizeCommandParam(op);
    await this.sendCommand(`G ${safe}`);
  }

  /**
   * What this rig can do, from `\dump_caps` (its last line is `RPRT 0`,
   * which ends the reply). Read once per connection.
   */
  async getTunerCaps(): Promise<{ tunerFunc: boolean; tuneOp: boolean }> {
    if (!this.tunerCaps) {
      const dump = await this.sendCommand("\\dump_caps", 10_000);
      this.tunerCaps = parseTunerCaps(dump);
    }
    return this.tunerCaps;
  }

  async getVFO(): Promise<"A" | "B"> {
    const resp = await this.sendCommand("v");
    const trimmed = resp.trim().toUpperCase();
    // rigctld returns "VFOA", "VFOB", "Main", "Sub", "currVFO", etc.
    if (trimmed.includes("B") || trimmed.includes("SUB")) return "B";
    return "A";
  }

  async setVFO(vfo: string): Promise<void> {
    const target = vfo.toUpperCase() === "B" ? "VFOB" : "VFOA";
    await this.sendSet(`V ${target}`);
  }
}

// ============================================================================
// Flrig XML-RPC Backend
// ============================================================================

/**
 * One XML-RPC parameter. Flrig reads each parameter as one fixed type and
 * faults with "type error" on any other, so a frequency must go as a double
 * and PTT as an int (flrig src/server/xml_server.cxx).
 */
type XmlRpcParam =
  | { type: "string"; value: string }
  | { type: "double" | "int"; value: number };

function xmlRpcParamXml(param: XmlRpcParam): string {
  const text =
    param.type === "string" ? escapeXml(param.value) : String(param.value);
  return `<param><value><${param.type}>${text}</${param.type}></value></param>`;
}

/**
 * Flrig 2.x. Its method names differ from what one would guess:
 * `rig.get_vfo` answers the current VFO's frequency and `rig.set_vfo` sets
 * it; `rig.get_AB`/`rig.set_AB` read and pick VFO A or B. There is no
 * `rig.get_frequency`.
 */
class FlrigBackend {
  private readonly host: string;
  private readonly port: number;

  constructor(host: string, port: number) {
    this.host = host;
    this.port = port;
  }

  /** Attempt to probe Flrig availability */
  async probe(): Promise<boolean> {
    try {
      const resp = await this.xmlRpcCall("rig.get_vfo");
      return resp !== null;
    } catch {
      return false;
    }
  }

  /** Make an XML-RPC call to Flrig */
  private xmlRpcCall(
    method: string,
    params: XmlRpcParam[] = [],
  ): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const paramsXml = params.map(xmlRpcParamXml).join("");

      const body =
        `<?xml version="1.0"?>` +
        `<methodCall>` +
        `<methodName>${method}</methodName>` +
        `<params>${paramsXml}</params>` +
        `</methodCall>`;

      const req = httpRequest(
        {
          hostname: this.host,
          port: this.port,
          method: "POST",
          path: "/RPC2",
          headers: {
            "Content-Type": "text/xml",
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: 3000,
        },
        (res) => {
          let data = "";
          res.setEncoding("utf-8");
          res.on("data", (chunk: string) => {
            data += chunk;
          });
          res.on("end", () => {
            try {
              // extractXmlRpcValue throws on fault responses
              const value = extractXmlRpcValue(data);
              resolve(value);
            } catch (err) {
              reject(err);
            }
          });
        },
      );

      req.on("error", (err: Error) => {
        reject(err);
      });

      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Flrig request timed out"));
      });

      req.write(body);
      req.end();
    });
  }

  async getFrequency(): Promise<number> {
    const resp = await this.xmlRpcCall("rig.get_vfo");
    if (resp === null) {
      throw new Error("Flrig: empty response for get_frequency");
    }
    const freq = parseInt(resp, 10);
    if (isNaN(freq)) {
      throw new Error(
        `Flrig: invalid frequency response ${JSON.stringify(resp)}`,
      );
    }
    return freq;
  }

  async getMode(): Promise<string> {
    const resp = await this.xmlRpcCall("rig.get_mode");
    if (resp === null) {
      throw new Error("Flrig: empty response for get_mode");
    }
    return resp;
  }

  async getVFO(): Promise<string> {
    const resp = await this.xmlRpcCall("rig.get_AB");
    if (resp === null) {
      throw new Error("Flrig: empty response for get_AB");
    }
    return resp;
  }

  async getPTT(): Promise<boolean> {
    const resp = await this.xmlRpcCall("rig.get_ptt");
    if (resp === null) {
      throw new Error("Flrig: empty response for get_ptt");
    }
    return resp === "1";
  }

  async getSMeter(): Promise<number> {
    const resp = await this.xmlRpcCall("rig.get_smeter");
    if (resp === null) {
      throw new Error("Flrig: empty response for get_smeter");
    }
    const val = parseInt(resp, 10);
    if (isNaN(val)) {
      throw new Error(
        `Flrig: invalid S-meter response ${JSON.stringify(resp)}`,
      );
    }
    // Flrig rig.get_smeter returns 0-100 (meter percentage).
    // Convert to absolute dBm: 0% → -121 dBm (S1), 100% → -23 dBm (S9+50).
    const S1_DBM = -121;
    const DBM_RANGE = 98; // -23 - (-121)
    return S1_DBM + (Math.max(0, Math.min(100, val)) / 100) * DBM_RANGE;
  }

  async setFrequency(hz: number): Promise<void> {
    if (!Number.isFinite(hz) || hz < 0) {
      throw new Error(`Invalid frequency: ${hz}`);
    }
    await this.xmlRpcCall("rig.set_frequency", [
      { type: "double", value: Math.round(hz) },
    ]);
  }

  async setMode(mode: string): Promise<void> {
    const safe = sanitizeCommandParam(mode);
    if (!safe) {
      throw new Error("Mode string is empty after sanitization");
    }
    await this.xmlRpcCall("rig.set_mode", [{ type: "string", value: safe }]);
  }

  async setVFO(vfo: "A" | "B"): Promise<void> {
    await this.xmlRpcCall("rig.set_AB", [{ type: "string", value: vfo }]);
  }

  async setPTT(on: boolean): Promise<void> {
    await this.xmlRpcCall("rig.set_ptt", [{ type: "int", value: on ? 1 : 0 }]);
  }

  disconnect(): void {
    // HTTP is stateless — nothing to close
  }
}

// ============================================================================
// XML Helpers
// ============================================================================

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Extract the value from an XML-RPC response.
 * Throws on fault responses instead of silently returning null.
 */
function extractXmlRpcValue(xml: string): string | null {
  // Detect XML-RPC fault responses
  if (xml.includes("<fault>")) {
    const faultCode = xml.match(
      /<name>faultCode<\/name>\s*<value>\s*<(?:int|i4)>(-?\d+)/,
    );
    const faultString = xml.match(
      /<name>faultString<\/name>\s*<value>\s*(?:<string>)?([^<]*)/,
    );
    throw new Error(
      `XML-RPC fault ${faultCode?.[1] ?? "?"}: ${faultString?.[1]?.trim() ?? "unknown error"}`,
    );
  }

  // Extract value: handles <value><string>...</string></value> and <value>...</value>
  const valueMatch = xml.match(/<value>(?:<[^>]+>)?([^<]*)/);
  return valueMatch ? valueMatch[1].trim() : null;
}

// ============================================================================
// RigController
// ============================================================================

export class RigController {
  private readonly config: {
    hamlibHost: string;
    hamlibPort: number;
    flrigHost: string;
    flrigPort: number;
    pollInterval: number;
    icomSerial?: IcomSerialConfig;
    icomNetwork?: IcomNetworkConfig;
  };
  private backend: RigBackend = "none";
  private hamlib: HamlibBackend | null = null;
  private flrig: FlrigBackend | null = null;
  private icomSerial: IcomSerialBackend | null = null;
  private icomNetwork: IcomNetworkBackend | null = null;
  private icomStatusDispose: (() => void) | null = null;
  private icomSmeterDispose: (() => void) | null = null;
  private icomErrorDispose: (() => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private stopped = false;
  /** Bumped by stop(); a start that sees it change gives up (#5167). */
  private generation = 0;
  private startPromise: Promise<RigBackend> | null = null;
  private reconnectProbeTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectProbeDelayMs = 5000;

  // Connection health
  private consecutiveErrors = 0;
  private readonly maxConsecutiveErrors = 10;
  private lastSuccessfulPoll: number | null = null;

  // Last known status (for change detection)
  private lastStatus: RigStatus | null = null;
  private smeterWarned = false;
  private vfoWarned = false;
  private ritWarned = false;
  private xitWarned = false;
  private splitWarned = false;
  private anfWarned = false;
  private qskWarned = false;
  private voxWarned = false;
  private cwSpeedWarned = false;
  private ifShiftWarned = false;
  private txMeterWarned = false;
  /** Cleared for the session once rigctld says PTT cannot be read. */
  private pttReadable = true;
  /**
   * Hamlib: read the tuner (`u TUNER`) with the polls (#5465). Cleared for
   * the session when the rig's caps have no TUNER function or it refuses.
   */
  private tunerReadable = true;
  private tunerPolls = 0;
  /** The last `u TUNER` reading, carried between reads. */
  private hamlibTuner: TunerState | undefined;

  // Event handlers
  private statusHandlers: RigStatusHandler[] = [];
  private errorHandlers: RigErrorHandler[] = [];
  private smeterHandlers: Array<(dbm: number) => void> = [];
  private bandChangeHandlers: Array<(change: BandChange) => void> = [];
  /** The tuner state from the last tune command or radio reading; null when unknown. */
  private tunerState: TunerState | null = null;
  /** The tuner as the radio last reported it in a poll. */
  private polledTuner: TunerState | null = null;
  private tuneInFlight = false;
  private readonly bandTracker = new BandTracker((change) =>
    this.emitBandChange(change),
  );

  constructor(config?: RigControllerConfig) {
    this.config = {
      hamlibHost: config?.hamlibHost ?? "127.0.0.1",
      hamlibPort: config?.hamlibPort ?? 4532,
      flrigHost: config?.flrigHost ?? "127.0.0.1",
      flrigPort: config?.flrigPort ?? 12345,
      pollInterval: config?.pollInterval ?? 200,
      icomSerial: config?.icomSerial,
      icomNetwork: config?.icomNetwork,
    };
  }

  // --------------------------------------------------------------------------
  // Event Registration (returns disposer to prevent handler accumulation)
  // --------------------------------------------------------------------------

  onStatus(handler: RigStatusHandler): () => void {
    this.statusHandlers.push(handler);
    return () => {
      const idx = this.statusHandlers.indexOf(handler);
      if (idx >= 0) this.statusHandlers.splice(idx, 1);
    };
  }

  /** The radio settled on a different band (debounced; see BandTracker). */
  onBandChange(handler: (change: BandChange) => void): () => void {
    this.bandChangeHandlers.push(handler);
    return () => {
      const idx = this.bandChangeHandlers.indexOf(handler);
      if (idx >= 0) this.bandChangeHandlers.splice(idx, 1);
    };
  }

  onError(handler: RigErrorHandler): () => void {
    this.errorHandlers.push(handler);
    return () => {
      const idx = this.errorHandlers.indexOf(handler);
      if (idx >= 0) this.errorHandlers.splice(idx, 1);
    };
  }

  onSmeter(handler: (dbm: number) => void): () => void {
    this.smeterHandlers.push(handler);
    return () => {
      const idx = this.smeterHandlers.indexOf(handler);
      if (idx >= 0) this.smeterHandlers.splice(idx, 1);
    };
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  /** Auto-detect backend and start polling */
  async start(): Promise<RigBackend> {
    this.stopped = false;

    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null;
    });

    return this.startPromise;
  }

  private async startInternal(): Promise<RigBackend> {
    const generation = this.generation;
    // stop() already released whatever this start had opened.
    const stoppedMeanwhile = () => generation !== this.generation;
    this.stopPolling();
    this.clearReconnectProbe();
    this.disposeIcomNetwork();
    // A serial port this controller held must be closed before it is probed.
    await this.disposeIcomSerial();
    if (stoppedMeanwhile()) return "none";

    if (this.hamlib) {
      this.hamlib.disconnect();
      this.hamlib = null;
    }

    if (this.flrig) {
      this.flrig.disconnect();
      this.flrig = null;
    }

    // Try ICOM serial first (direct USB CI-V, best latency)
    if (this.config.icomSerial) {
      try {
        const icomSerial = new IcomSerialBackend(this.config.icomSerial);
        this.icomSerial = icomSerial;
        const found = await icomSerial.probe();
        if (stoppedMeanwhile()) return "none";
        if (found) {
          await icomSerial.start();
          if (stoppedMeanwhile()) return "none";
          this.backend = "icom-serial";
          this.lastStatus = null;
          this.wireIcomSerialEvents();
          return "icom-serial";
        }
      } catch {
        // ICOM serial probe failed, try next backend
      }
      if (stoppedMeanwhile()) return "none";
      if (this.icomSerial) {
        await this.icomSerial.stop();
        this.icomSerial = null;
      }
      if (stoppedMeanwhile()) return "none";
    }

    // Try ICOM network (RS-BA1 UDP, second priority)
    if (this.config.icomNetwork) {
      try {
        const icomNetwork = new IcomNetworkBackend(this.config.icomNetwork);
        this.icomNetwork = icomNetwork;
        const found = await icomNetwork.probe();
        if (stoppedMeanwhile()) return "none";
        if (found) {
          await icomNetwork.start();
          if (stoppedMeanwhile()) {
            icomNetwork.stop();
            return "none";
          }
          this.backend = "icom-network";
          this.lastStatus = null;
          this.wireIcomNetworkEvents();
          return "icom-network";
        }
      } catch {
        // ICOM network probe failed, try next backend
      }
      if (stoppedMeanwhile()) return "none";
      if (this.icomNetwork) {
        this.icomNetwork.stop();
        this.icomNetwork = null;
      }
    }

    // Try Hamlib
    const hamlib = new HamlibBackend(
      this.config.hamlibHost,
      this.config.hamlibPort,
    );
    this.hamlib = hamlib;
    const hamlibFound = await hamlib.probe();
    if (stoppedMeanwhile()) {
      hamlib.disconnect();
      return "none";
    }
    if (hamlibFound) {
      this.backend = "hamlib";
      this.lastStatus = null;
      this.pttReadable = true;
      this.tunerReadable = true;
      this.tunerPolls = 0;
      this.hamlibTuner = undefined;
      this.startPolling();
      return "hamlib";
    }
    this.hamlib.disconnect();
    this.hamlib = null;

    // Try Flrig
    this.flrig = new FlrigBackend(this.config.flrigHost, this.config.flrigPort);
    const flrigFound = await this.flrig.probe();
    if (stoppedMeanwhile()) return "none";
    if (flrigFound) {
      this.backend = "flrig";
      this.lastStatus = null;
      this.startPolling();
      return "flrig";
    }
    this.flrig = null;

    this.backend = "none";
    this.emitStatus({
      connected: false,
    });
    this.scheduleReconnectProbe();

    return "none";
  }

  /**
   * Stop polling and disconnect, cancelling a start in progress. Resolves
   * once a serial port is closed and free for the next controller.
   */
  stop(): Promise<void> {
    this.stopped = true;
    this.bandTracker.reset();
    this.generation += 1;
    this.stopPolling();
    this.clearReconnectProbe();
    const serialClosed = this.disposeIcomSerial();
    this.disposeIcomNetwork();

    if (this.hamlib) {
      this.hamlib.disconnect();
      this.hamlib = null;
    }

    if (this.flrig) {
      this.flrig.disconnect();
      this.flrig = null;
    }

    this.backend = "none";
    this.lastStatus = null;
    this.consecutiveErrors = 0;
    return serialClosed;
  }

  /** Wire up event forwarding from IcomSerialBackend */
  private wireIcomSerialEvents(): void {
    if (!this.icomSerial) return;

    this.icomStatusDispose = this.icomSerial.onStatus((status) => {
      if (!this.statusEquals(status, this.lastStatus)) {
        this.lastStatus = status;
        this.emitStatus(status);
      }
      // Emit S-meter separately
      if (status.smeter != null) {
        this.emitSmeter(status.smeter);
      }
    });

    this.icomSmeterDispose = this.icomSerial.onSmeter((dbm) => {
      this.emitSmeter(dbm);
    });

    this.icomErrorDispose = this.icomSerial.onError((msg) => {
      this.emitError(new Error(msg));
      // Backend reported fatal error — clean up and reconnect
      void this.disposeIcomSerial();
      this.backend = "none";
      this.lastStatus = null;
      this.emitStatus({ connected: false });
      this.scheduleReconnectProbe();
    });
  }

  /** Clean up ICOM serial backend and event handlers */
  private disposeIcomSerial(): Promise<void> {
    this.icomStatusDispose?.();
    this.icomStatusDispose = null;
    this.icomSmeterDispose?.();
    this.icomSmeterDispose = null;
    this.icomErrorDispose?.();
    this.icomErrorDispose = null;

    if (!this.icomSerial) return Promise.resolve();
    const closed = this.icomSerial.stop();
    this.icomSerial = null;
    return closed;
  }

  /** Wire up event forwarding from IcomNetworkBackend */
  private wireIcomNetworkEvents(): void {
    if (!this.icomNetwork) return;

    this.icomStatusDispose = this.icomNetwork.onStatus((status) => {
      if (!this.statusEquals(status, this.lastStatus)) {
        this.lastStatus = status;
        this.emitStatus(status);
      }
      // Emit S-meter separately
      if (status.smeter != null) {
        this.emitSmeter(status.smeter);
      }
    });

    this.icomSmeterDispose = this.icomNetwork.onSmeter((dbm) => {
      this.emitSmeter(dbm);
    });

    this.icomErrorDispose = this.icomNetwork.onError((msg) => {
      this.emitError(new Error(msg));
      // Backend reported fatal error — clean up and reconnect
      this.disposeIcomNetwork();
      this.backend = "none";
      this.lastStatus = null;
      this.emitStatus({ connected: false });
      this.scheduleReconnectProbe();
    });
  }

  /** Clean up ICOM network backend and event handlers */
  private disposeIcomNetwork(): void {
    // Re-use the same dispose slots (only one ICOM backend active at a time)
    if (this.icomNetwork) {
      this.icomStatusDispose?.();
      this.icomStatusDispose = null;
      this.icomSmeterDispose?.();
      this.icomSmeterDispose = null;
      this.icomErrorDispose?.();
      this.icomErrorDispose = null;

      this.icomNetwork.stop();
      this.icomNetwork = null;
    }
  }

  getBackend(): RigBackend {
    return this.backend;
  }

  getStatusSnapshot(): RigStatus {
    if (this.lastStatus) {
      return this.decorate(this.lastStatus);
    }
    return { connected: this.backend !== "none" };
  }

  getHealthInfo(): {
    backend: RigBackend;
    consecutiveErrors: number;
    lastSuccessfulPoll: number | null;
  } {
    return {
      backend: this.backend,
      consecutiveErrors: this.consecutiveErrors,
      lastSuccessfulPoll: this.lastSuccessfulPoll,
    };
  }

  /** Whether the active backend provides built-in spectrum data */
  get hasBuiltinSpectrum(): boolean {
    return (
      (this.backend === "icom-serial" && this.icomSerial !== null) ||
      (this.backend === "icom-network" && this.icomNetwork !== null)
    );
  }

  /** Whether the active backend provides built-in audio streaming */
  get hasBuiltinAudio(): boolean {
    return (
      (this.backend === "icom-network" && this.icomNetwork !== null) ||
      (this.backend === "icom-serial" && this.icomSerial !== null)
    );
  }

  /** Subscribe to spectrum data (works with icom-serial and icom-network backends) */
  onSpectrum(handler: (line: CivSpectrumLine) => void): (() => void) | null {
    if (this.backend === "icom-serial" && this.icomSerial) {
      return this.icomSerial.onSpectrum(handler);
    }
    if (this.backend === "icom-network" && this.icomNetwork) {
      return this.icomNetwork.onSpectrum(handler);
    }
    return null;
  }

  /** Subscribe to audio data (works with icom-network and icom-serial backends) */
  onAudio(
    handler: (samples: Int16Array, sampleRate: number) => void,
  ): (() => void) | null {
    if (this.backend === "icom-network" && this.icomNetwork) {
      return this.icomNetwork.onAudio(handler);
    }
    if (this.backend === "icom-serial" && this.icomSerial) {
      return this.icomSerial.onAudio(handler);
    }
    return null;
  }

  /** Start spectrum/scope data from the radio */
  async startSpectrum(): Promise<boolean> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.startSpectrum();
      return true;
    }
    if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.startSpectrum();
      return true;
    }
    return false;
  }

  /** Stop spectrum/scope data */
  async stopSpectrum(): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.stopSpectrum();
    }
    if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.stopSpectrum();
    }
  }

  /** Start audio stream from the active backend */
  async startAudio(): Promise<boolean> {
    if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.startAudioStream();
      return true;
    }
    if (this.backend === "icom-serial" && this.icomSerial) {
      return this.icomSerial.startAudio();
    }
    return false;
  }

  /** Stop audio stream from the active backend */
  stopAudio(): void {
    if (this.backend === "icom-network" && this.icomNetwork) {
      this.icomNetwork.stopAudioStream();
    }
    if (this.backend === "icom-serial" && this.icomSerial) {
      this.icomSerial.stopAudio();
    }
  }

  /** Get the ICOM model name (when using icom-serial or icom-network backend) */
  getIcomModelName(): string | null {
    return this.icomSerial?.modelName ?? this.icomNetwork?.modelName ?? null;
  }

  // --------------------------------------------------------------------------
  // Set Commands
  // --------------------------------------------------------------------------

  async setFrequency(hz: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setFrequency(hz);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setFrequency(hz);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFrequency(hz);
    } else if (this.backend === "flrig" && this.flrig) {
      await this.flrig.setFrequency(hz);
    } else {
      throw new Error("No rig backend connected");
    }
  }

  async setMode(mode: string): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setMode(mode);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setMode(mode);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setMode(mode);
    } else if (this.backend === "flrig" && this.flrig) {
      await this.flrig.setMode(mode);
    } else {
      throw new Error("No rig backend connected");
    }
  }

  async setPTT(on: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setPTT(on);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setPTT(on);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setPTT(on);
    } else if (this.backend === "flrig" && this.flrig) {
      await this.flrig.setPTT(on);
    } else {
      throw new Error("PTT control requires an active backend");
    }
  }

  /**
   * Start the radio's internal antenna tuner, or turn it on or off (#5014).
   * The caller enforces PTT safety; the radio itself transmits while tuning.
   */
  async tune(
    action: TuneAction,
    timeoutMs = TUNE_TIMEOUT_MS,
    pollMs = TUNE_POLL_MS,
  ): Promise<TuneResult> {
    if (this.tuneInFlight) throw new Error("A tune is already running");
    this.tuneInFlight = true;
    try {
      const icom =
        this.backend === "icom-serial"
          ? this.icomSerial
          : this.backend === "icom-network"
            ? this.icomNetwork
            : null;
      if (icom) {
        return await runCivTune(icom, action, timeoutMs, pollMs, (state) =>
          this.setTunerState(state),
        );
      }
      if (this.backend === "hamlib" && this.hamlib) {
        return await this.tuneHamlib(this.hamlib, action);
      }
      throw new Error("Tuner control requires Hamlib or ICOM backend");
    } finally {
      this.tuneInFlight = false;
    }
  }

  private async tuneHamlib(
    hamlib: HamlibBackend,
    action: TuneAction,
  ): Promise<TuneResult> {
    const caps = await hamlib.getTunerCaps();
    if (action === "start") {
      if (!caps.tuneOp) throw new Error("This radio has no tuner Hamlib can start");
      await hamlib.vfoOp("TUNE");
      // Hamlib returns once the radio takes the command; it cannot say when
      // the tune ends.
      this.setTunerState(null);
      return { action, result: "started", tuner: null };
    }
    if (!caps.tunerFunc) throw new Error("This radio has no tuner Hamlib can switch");
    await hamlib.setFunc("TUNER", action === "on");
    const on = await hamlib.getFunc("TUNER");
    const tuner: TunerState = on ? "on" : "off";
    this.setTunerState(tuner);
    return { action, result: "done", tuner };
  }

  private setTunerState(state: TunerState | null): void {
    if (this.tunerState === state) return;
    this.tunerState = state;
    if (this.lastStatus?.connected) this.emitStatus(this.lastStatus);
  }

  async setNb(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setFunc("NB", enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setFunc("NB", enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("NB", enabled);
    } else {
      throw new Error("NB control requires Hamlib or ICOM backend");
    }
  }

  async setNr(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setFunc("NR", enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setFunc("NR", enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("NR", enabled);
    } else {
      throw new Error("NR control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set AGC (Automatic Gain Control) mode.
   * @param mode 0=OFF, 1=FAST, 2=MED, 3=SLOW
   */
  async setAgc(mode: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setAgc(mode);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setAgc(mode);
    } else if (this.backend === "hamlib" && this.hamlib) {
      // AGC is a Hamlib level: 0 = off, 1 = fast, 2 = medium, 3 = slow
      await this.hamlib.setLevel("AGC", mode);
    } else {
      throw new Error("AGC control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set a named Hamlib level (e.g., "AF", "RF", "SQL", "RFPOWER", "MICGAIN",
   * "MONITOR_GAIN", "COMP", "VOXGAIN"). Values are floats 0.0-1.0 for most
   * levels, or specific dB values for PREAMP/ATT.
   */
  async setGainLevel(level: string, value: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setLevel(level, value);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setLevel(level, value);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setLevel(level, value);
    } else {
      throw new Error("Gain control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Toggle a named Hamlib function (e.g., "VOX", "COMP", "TUNER").
   */
  async setFunction(func: string, enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setFunc(func, enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setFunc(func, enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc(func, enabled);
    } else {
      throw new Error("Function control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set filter passband width. Uses the Hamlib `M <mode> <passband>` command
   * with the current mode and the given passband in Hz.
   */
  async setPassband(passbandHz: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setPassband(passbandHz);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setPassband(passbandHz);
    } else if (this.backend === "hamlib" && this.hamlib) {
      const modeInfo = await this.hamlib.getMode();
      await this.hamlib.setMode(modeInfo.mode, passbandHz);
    } else {
      throw new Error("Filter control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set the antenna port. Maps the 1-indexed antenna number to Hamlib `Y <ant>`.
   */
  async setAntenna(antIndex: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setAntenna(String(antIndex));
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setAntenna(String(antIndex));
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setAntenna(antIndex);
    } else {
      throw new Error("Antenna control requires Hamlib or ICOM backend");
    }
  }

  async setVFO(vfo: "A" | "B"): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setVFO(vfo);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setVFO(vfo);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setVFO(vfo);
    } else if (this.backend === "flrig" && this.flrig) {
      await this.flrig.setVFO(vfo);
    } else {
      throw new Error("VFO control requires an active backend");
    }
  }

  /**
   * Set RIT (Receiver Incremental Tuning).
   * Enables/disables the function and optionally sets the offset in Hz.
   */
  async setRit(enabled: boolean, offsetHz?: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setRit(enabled, offsetHz);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setRit(enabled, offsetHz);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("RIT", enabled);
      if (offsetHz !== undefined) {
        await this.hamlib.setLevel("RIT", offsetHz);
      }
    } else {
      throw new Error("RIT control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set XIT (Transmitter Incremental Tuning).
   * Enables/disables the function and optionally sets the offset in Hz.
   */
  async setXit(enabled: boolean, offsetHz?: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setXit(enabled, offsetHz);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setXit(enabled, offsetHz);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("XIT", enabled);
      if (offsetHz !== undefined) {
        await this.hamlib.setLevel("XIT", offsetHz);
      }
    } else {
      throw new Error("XIT control requires Hamlib or ICOM backend");
    }
  }

  /**
   * Set split operation (TX on VFO-B, RX on VFO-A).
   * Uses the rigctld `S` command.
   */
  async setSplit(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setSplit(enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setSplit(enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.sendSet(`S ${enabled ? 1 : 0} VFOB`);
    } else {
      throw new Error("Split control requires Hamlib or ICOM backend");
    }
  }

  /** Set ANF (Auto Notch Filter) on/off. */
  async setAnf(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setAnf(enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setAnf(enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("ANF", enabled);
    } else {
      throw new Error("ANF control requires Hamlib or ICOM backend");
    }
  }

  /** Set QSK (full break-in CW) on/off. Uses Hamlib FBKIN function. */
  async setQsk(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setQsk(enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setQsk(enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("FBKIN", enabled);
    } else {
      throw new Error("QSK control requires Hamlib or ICOM backend");
    }
  }

  /** Set VOX (voice-operated transmit) on/off. */
  async setVox(enabled: boolean): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setVox(enabled);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setVox(enabled);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setFunc("VOX", enabled);
    } else {
      throw new Error("VOX control requires Hamlib or ICOM backend");
    }
  }

  /** Set IF shift in Hz. */
  async setIfShift(hz: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setIfShift(hz);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setIfShift(hz);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setLevel("IF", hz);
    } else {
      throw new Error("IF shift control requires Hamlib or ICOM backend");
    }
  }

  /** Set CW keyer speed in WPM. */
  async setCwSpeed(wpm: number): Promise<void> {
    if (this.backend === "icom-serial" && this.icomSerial) {
      await this.icomSerial.setCwSpeed(wpm);
    } else if (this.backend === "icom-network" && this.icomNetwork) {
      await this.icomNetwork.setCwSpeed(wpm);
    } else if (this.backend === "hamlib" && this.hamlib) {
      await this.hamlib.setLevel("KEYSPD", wpm);
    } else {
      throw new Error("CW speed control requires Hamlib or ICOM backend");
    }
  }

  // --------------------------------------------------------------------------
  // Polling
  // --------------------------------------------------------------------------

  private startPolling(): void {
    if (this.pollTimer) return;

    this.pollTimer = setInterval(() => {
      if (!this.polling) {
        this.polling = true;
        this.poll()
          .catch((err: unknown) => {
            this.handlePollError(
              err instanceof Error ? err : new Error(String(err)),
            );
          })
          .finally(() => {
            this.polling = false;
          });
      }
    }, this.config.pollInterval);

    // Do an initial poll immediately
    this.polling = true;
    this.poll()
      .catch((err: unknown) => {
        this.handlePollError(
          err instanceof Error ? err : new Error(String(err)),
        );
      })
      .finally(() => {
        this.polling = false;
      });
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private async poll(): Promise<void> {
    let status: RigStatus;

    if (this.backend === "hamlib" && this.hamlib) {
      const freq = await this.hamlib.getFrequency();
      const modeInfo = await this.hamlib.getMode();
      // PTT — non-fatal when rigctld has no PTT type configured
      let ptt: boolean | undefined;
      if (this.pttReadable) {
        try {
          ptt = await this.hamlib.getPTT();
        } catch (err) {
          if (!isRigctldUnsupported(err)) throw err;
          this.pttReadable = false;
          console.warn(
            `[rig] PTT state not readable via Hamlib (rigctld started without -P?): ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // S-meter — non-fatal, not all rigs support it
      let smeter: number | undefined;
      try {
        smeter = await this.hamlib.getSMeter();
      } catch (err) {
        // Log once so the user knows S-meter isn't available
        if (!this.smeterWarned) {
          this.smeterWarned = true;
          console.warn(
            `[rig] S-meter not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // VFO — non-fatal, not all rigs support it
      let vfo: "A" | "B" | undefined;
      try {
        vfo = await this.hamlib.getVFO();
      } catch (err) {
        if (!this.vfoWarned) {
          this.vfoWarned = true;
          console.warn(
            `[rig] VFO query not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // RIT — non-fatal
      let rit: { enabled: boolean; offsetHz: number } | undefined;
      try {
        const ritEnabled = await this.hamlib.getFunc("RIT");
        const ritOffset = await this.hamlib.getLevel("RIT");
        rit = { enabled: ritEnabled, offsetHz: ritOffset };
      } catch (err) {
        if (!this.ritWarned) {
          this.ritWarned = true;
          console.warn(
            `[rig] RIT not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // XIT — non-fatal
      let xit: { enabled: boolean; offsetHz: number } | undefined;
      try {
        const xitEnabled = await this.hamlib.getFunc("XIT");
        const xitOffset = await this.hamlib.getLevel("XIT");
        xit = { enabled: xitEnabled, offsetHz: xitOffset };
      } catch (err) {
        if (!this.xitWarned) {
          this.xitWarned = true;
          console.warn(
            `[rig] XIT not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // Split — non-fatal
      let split: boolean | undefined;
      try {
        // `s` answers two lines: split on/off, then the TX VFO.
        const splitResp = await this.hamlib.sendCommand("s", 2);
        const splitVal = parseRigctldNumber(
          splitResp.split("\n")[0] ?? "",
          "getSplit",
        );
        split = splitVal !== 0;
      } catch (err) {
        if (!this.splitWarned) {
          this.splitWarned = true;
          console.warn(
            `[rig] Split query not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // ANF — non-fatal
      let anf: boolean | undefined;
      try {
        anf = await this.hamlib.getFunc("ANF");
      } catch (err) {
        if (!this.anfWarned) {
          this.anfWarned = true;
          console.warn(
            `[rig] ANF not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // QSK (FBKIN) — non-fatal
      let qsk: boolean | undefined;
      try {
        qsk = await this.hamlib.getFunc("FBKIN");
      } catch (err) {
        if (!this.qskWarned) {
          this.qskWarned = true;
          console.warn(
            `[rig] QSK/FBKIN not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // VOX — non-fatal
      let vox: boolean | undefined;
      try {
        vox = await this.hamlib.getFunc("VOX");
      } catch (err) {
        if (!this.voxWarned) {
          this.voxWarned = true;
          console.warn(
            `[rig] VOX not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // CW speed — non-fatal
      let cwSpeed: number | undefined;
      try {
        cwSpeed = await this.hamlib.getLevel("KEYSPD");
      } catch (err) {
        if (!this.cwSpeedWarned) {
          this.cwSpeedWarned = true;
          console.warn(
            `[rig] CW speed not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // IF shift — non-fatal
      let ifShift: number | undefined;
      try {
        ifShift = await this.hamlib.getLevel("IF");
      } catch (err) {
        if (!this.ifShiftWarned) {
          this.ifShiftWarned = true;
          console.warn(
            `[rig] IF shift not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // AGC mode — non-fatal
      let agcMode: number | undefined;
      try {
        agcMode = await this.hamlib.getLevel("AGC");
      } catch {
        // AGC not available
      }

      // Tuner (#5465) — every few polls, on rigs whose caps have TUNER, so
      // the app knows it before any tuner command and follows the front panel.
      if (this.tunerReadable && this.tunerPolls++ % HAMLIB_TUNER_POLL_EVERY === 0) {
        try {
          const caps = await this.hamlib.getTunerCaps();
          if (caps.tunerFunc) {
            this.hamlibTuner = (await this.hamlib.getFunc("TUNER")) ? "on" : "off";
          } else {
            this.tunerReadable = false;
          }
        } catch (err) {
          this.tunerReadable = false;
          console.warn(
            `[rig] Tuner state not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      // TX metering (power, SWR, ALC) — non-fatal
      let txMeter: { powerW?: number; swr?: number; alc?: number } | undefined;
      try {
        const powerW = await this.hamlib.getLevel("RFPOWER_METER_WATTS");
        txMeter = { powerW };
      } catch {
        // powerW not available, try individual meters
      }
      try {
        const swr = await this.hamlib.getLevel("SWR");
        txMeter = { ...txMeter, swr };
      } catch {
        // SWR not available
      }
      try {
        const alc = await this.hamlib.getLevel("ALC");
        txMeter = { ...txMeter, alc };
      } catch (err) {
        if (!this.txMeterWarned && !txMeter) {
          this.txMeterWarned = true;
          console.warn(
            `[rig] TX metering not available via Hamlib: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      status = {
        connected: true,
        frequency: freq,
        mode: modeInfo.mode,
        ptt,
        smeter,
        vfo,
        rit,
        xit,
        split,
        anf,
        qsk,
        vox,
        cwSpeed,
        ifShift,
        txMeter,
        agcMode,
        ...(this.hamlibTuner ? { tuner: this.hamlibTuner } : {}),
      };
    } else if (this.backend === "flrig" && this.flrig) {
      const freq = await this.flrig.getFrequency();
      const mode = await this.flrig.getMode();
      const vfo = await this.flrig.getVFO();
      const ptt = await this.flrig.getPTT();

      let smeter: number | undefined;
      try {
        smeter = await this.flrig.getSMeter();
      } catch (err) {
        if (!this.smeterWarned) {
          this.smeterWarned = true;
          console.warn(
            `[rig] S-meter not available via Flrig: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      status = {
        connected: true,
        frequency: freq,
        mode,
        vfo: vfo === "B" ? "B" : "A",
        ptt,
        smeter,
      };
    } else {
      return;
    }

    this.consecutiveErrors = 0;
    this.lastSuccessfulPoll = Date.now();

    // Only emit if status changed
    if (!this.statusEquals(status, this.lastStatus)) {
      this.lastStatus = status;
      this.emitStatus(status);
    }

    // Emit S-meter separately (changes too frequently for status diffing)
    if (status.smeter != null) {
      this.emitSmeter(status.smeter);
    }
  }

  private handlePollError(error: Error): void {
    this.consecutiveErrors++;

    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      this.emitError(
        new Error(
          `Rig connection lost after ${this.consecutiveErrors} consecutive errors: ${error.message}`,
        ),
      );
      this.emitStatus({ connected: false });
      this.lastStatus = null;

      this.stopPolling();
      this.backend = "none";

      void this.disposeIcomSerial();
      this.disposeIcomNetwork();
      if (this.hamlib) {
        this.hamlib.disconnect();
        this.hamlib = null;
      }
      if (this.flrig) {
        this.flrig.disconnect();
        this.flrig = null;
      }

      this.scheduleReconnectProbe();
    }
  }

  private scheduleReconnectProbe(): void {
    if (this.reconnectProbeTimer || this.backend !== "none" || this.stopped)
      return;

    this.reconnectProbeTimer = setTimeout(() => {
      this.reconnectProbeTimer = null;
      if (this.backend !== "none" || this.stopped) return;

      this.start()
        .catch(() => {
          // Keep probing in the background until a backend comes online.
        })
        .finally(() => {
          if (this.backend === "none" && !this.stopped) {
            this.scheduleReconnectProbe();
          }
        });
    }, this.reconnectProbeDelayMs);
  }

  private clearReconnectProbe(): void {
    if (!this.reconnectProbeTimer) return;
    clearTimeout(this.reconnectProbeTimer);
    this.reconnectProbeTimer = null;
  }

  /** Shallow comparison of two RigStatus objects */
  private statusEquals(a: RigStatus, b: RigStatus | null): boolean {
    if (!b) return false;
    return (
      a.connected === b.connected &&
      a.frequency === b.frequency &&
      a.mode === b.mode &&
      a.power === b.power &&
      a.ptt === b.ptt &&
      a.vfo === b.vfo &&
      a.split === b.split &&
      a.rit?.enabled === b.rit?.enabled &&
      a.rit?.offsetHz === b.rit?.offsetHz &&
      a.xit?.enabled === b.xit?.enabled &&
      a.xit?.offsetHz === b.xit?.offsetHz &&
      a.anf === b.anf &&
      a.qsk === b.qsk &&
      a.vox === b.vox &&
      a.cwSpeed === b.cwSpeed &&
      a.ifShift === b.ifShift &&
      a.txMeter?.powerW === b.txMeter?.powerW &&
      a.txMeter?.swr === b.txMeter?.swr &&
      a.txMeter?.alc === b.txMeter?.alc &&
      a.tuner === b.tuner
    );
  }

  // --------------------------------------------------------------------------
  // Event Emission
  // --------------------------------------------------------------------------

  /** A backend status with what the bridge adds: band and tuner state. */
  private decorate(status: RigStatus): RigStatus {
    const decorated = withBand(status);
    if (status.connected && this.tunerState) decorated.tuner = this.tunerState;
    else delete decorated.tuner;
    return decorated;
  }

  private emitStatus(status: RigStatus): void {
    if (status.connected) {
      this.bandTracker.update(status.frequency);
      // A change the radio reports (the front-panel TUNER key) wins; an
      // unchanged reading does not undo a newer tune command's result.
      if (status.tuner !== undefined && status.tuner !== this.polledTuner) {
        this.polledTuner = status.tuner;
        this.tunerState = status.tuner;
      }
    } else {
      this.bandTracker.reset();
      this.tunerState = null;
      this.polledTuner = null;
    }
    const decorated = this.decorate(status);
    for (const handler of this.statusHandlers) {
      try {
        handler(decorated);
      } catch {
        /* swallow handler errors to prevent cascade failures */
      }
    }
  }

  private emitBandChange(change: BandChange): void {
    for (const handler of this.bandChangeHandlers) {
      try {
        handler(change);
      } catch {
        /* swallow handler errors to prevent cascade failures */
      }
    }
  }

  private emitError(error: Error): void {
    for (const handler of this.errorHandlers) {
      try {
        handler(error);
      } catch {
        /* swallow handler errors to prevent cascade failures */
      }
    }
  }

  private emitSmeter(dbm: number): void {
    for (const handler of this.smeterHandlers) {
      handler(dbm);
    }
  }
}
