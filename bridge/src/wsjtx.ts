/**
 * ProPulse Bridge — WSJT-X UDP Protocol Parser
 *
 * Listens for WSJT-X UDP datagrams and parses the QDataStream binary
 * format. Extracts Status, Decode, Clear, and QSO Logged messages.
 *
 * Protocol reference:
 *   https://sourceforge.net/p/wsjt/wsjtx/ci/master/tree/Network/NetworkMessage.hpp
 *
 * QDataStream encoding (big-endian):
 *   - uint32:  4 bytes
 *   - utf8:    uint32 length + bytes  (0xFFFFFFFF = null)
 *   - bool:    uint8
 *   - double:  8 bytes IEEE 754
 *   - QTime:   uint32 milliseconds since midnight
 */

import { createSocket, type Socket as UDPSocket, type RemoteInfo } from "node:dgram";
import type { WSJTXStatus, WSJTXDecode, WSJTXQSOLogged } from "./types.js";

// ============================================================================
// Constants
// ============================================================================

const WSJTX_MAGIC = 0xadbccbda;
const WSJTX_SCHEMA_VERSION = 2;

/** WSJT-X network message types */
const enum WSJTXMessageType {
  Heartbeat = 0,
  Status = 1,
  Decode = 2,
  Clear = 3,
  // Reply = 4,  (outbound only)
  QSOLogged = 5,
  Close = 6,
  // Replay = 7,
  // HaltTx = 8,
  // FreeText = 9,
  // WSPRDecode = 10,
  // Location = 11,
  LoggedADIF = 12,
}

// ============================================================================
// QDataStream Reader
// ============================================================================

class QDataStreamReader {
  private offset = 0;

  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  readUInt8(): number {
    if (this.remaining < 1) throw new RangeError("Buffer underflow: uint8");
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt32(): number {
    if (this.remaining < 4) throw new RangeError("Buffer underflow: uint32");
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readInt32(): number {
    if (this.remaining < 4) throw new RangeError("Buffer underflow: int32");
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readBool(): boolean {
    return this.readUInt8() !== 0;
  }

  readDouble(): number {
    if (this.remaining < 8) throw new RangeError("Buffer underflow: double");
    const v = this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readQTime(): number {
    return this.readUInt32(); // ms since midnight
  }

  /**
   * Read a QDataStream UTF-8 string.
   * Length prefix of 0xFFFFFFFF means null/empty.
   */
  readUtf8(): string | null {
    const len = this.readUInt32();
    if (len === 0xffffffff) return null;
    if (this.remaining < len)
      throw new RangeError("Buffer underflow: utf8 string");
    const s = this.buf.toString("utf-8", this.offset, this.offset + len);
    this.offset += len;
    return s;
  }

  /**
   * Skip forward by `n` bytes.
   */
  skip(n: number): void {
    if (this.remaining < n) throw new RangeError("Buffer underflow: skip");
    this.offset += n;
  }
}

// ============================================================================
// FT8/FT4 Message Text Parsing
// ============================================================================

/** Regex: CQ CALLSIGN GRID */
const CQ_REGEX =
  /^CQ\s+(?:(\w{2,4})\s+)?([A-Z0-9/]{3,})\s+([A-R]{2}\d{2}(?:[a-x]{2})?)$/i;

/** Regex: CALL1 CALL2 GRID */
const QSO_GRID_REGEX =
  /^([A-Z0-9/]{3,})\s+([A-Z0-9/]{3,})\s+([A-R]{2}\d{2}(?:[a-x]{2})?)$/i;

/** Regex: CALL1 CALL2 REPORT  (e.g. +05 or -15 or R+05 or R-15 or RR73 or 73) */
const QSO_REPORT_REGEX =
  /^([A-Z0-9/]{3,})\s+([A-Z0-9/]{3,})\s+(R?[+-]\d{2}|RR73|RRR|73)$/i;

interface ExtractedCall {
  callsign?: string;
  grid?: string;
}

function extractCallInfo(message: string): ExtractedCall {
  const trimmed = message.trim();

  // CQ [directed] CALL GRID
  const cqMatch = trimmed.match(CQ_REGEX);
  if (cqMatch) {
    return { callsign: cqMatch[2], grid: cqMatch[3] };
  }

  // CALL1 CALL2 GRID
  const gridMatch = trimmed.match(QSO_GRID_REGEX);
  if (gridMatch) {
    return { callsign: gridMatch[2], grid: gridMatch[3] };
  }

  // CALL1 CALL2 REPORT
  const reportMatch = trimmed.match(QSO_REPORT_REGEX);
  if (reportMatch) {
    return { callsign: reportMatch[2] };
  }

  return {};
}

// ============================================================================
// Decode Statistics Tracker
// ============================================================================

interface DecodeStats {
  recentDecodes: number[];
  uniqueCallsigns: Map<string, number>;
}

const STATS_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

function createDecodeStats(): DecodeStats {
  return {
    recentDecodes: [],
    uniqueCallsigns: new Map(),
  };
}

function recordDecode(stats: DecodeStats, callsign?: string): void {
  const now = Date.now();
  stats.recentDecodes.push(now);

  if (callsign) {
    stats.uniqueCallsigns.set(callsign, now);
  }

  // Prune old entries
  const cutoff = now - STATS_WINDOW_MS;
  stats.recentDecodes = stats.recentDecodes.filter((t) => t > cutoff);
  for (const [call, ts] of stats.uniqueCallsigns) {
    if (ts < cutoff) stats.uniqueCallsigns.delete(call);
  }
}

// ============================================================================
// Event Handler Types
// ============================================================================

type StatusHandler = (status: WSJTXStatus, instanceId: string) => void;
type DecodeHandler = (decode: WSJTXDecode, instanceId: string) => void;
type QSOLoggedHandler = (qso: WSJTXQSOLogged, instanceId: string) => void;
type ClearHandler = (window: string | undefined, instanceId: string) => void;
type ErrorHandler = (error: Error) => void;

// ============================================================================
// WSJTXListener
// ============================================================================

interface WSJTXContext {
  lastSeen: number;
  status?: WSJTXStatus;
  endpoint?: { address: string; port: number; schema: number };
  lastReplay?: number;
  suppressReplayUntil?: number;
}

export class WSJTXListener {
  private socket: UDPSocket | null = null;
  private readonly port: number;
  private readonly statsPerInstance = new Map<string, DecodeStats>();
  private readonly contexts = new Map<string, WSJTXContext>();

  // Event handlers
  private heartbeatHandlers: ((instanceId: string) => void)[] = [];
  private statusHandlers: StatusHandler[] = [];
  private decodeHandlers: DecodeHandler[] = [];
  private qsoLoggedHandlers: QSOLoggedHandler[] = [];
  private clearHandlers: ClearHandler[] = [];
  private errorHandlers: ErrorHandler[] = [];

  constructor(port = 2237) {
    this.port = port;
  }

  // --------------------------------------------------------------------------
  // Event Registration
  // --------------------------------------------------------------------------

  onHeartbeat(handler: (instanceId: string) => void): () => void {
    this.heartbeatHandlers.push(handler);
    return () => {
      const idx = this.heartbeatHandlers.indexOf(handler);
      if (idx >= 0) this.heartbeatHandlers.splice(idx, 1);
    };
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.push(handler);
    return () => {
      const idx = this.statusHandlers.indexOf(handler);
      if (idx >= 0) this.statusHandlers.splice(idx, 1);
    };
  }

  onDecode(handler: DecodeHandler): () => void {
    this.decodeHandlers.push(handler);
    return () => {
      const idx = this.decodeHandlers.indexOf(handler);
      if (idx >= 0) this.decodeHandlers.splice(idx, 1);
    };
  }

  onQSOLogged(handler: QSOLoggedHandler): () => void {
    this.qsoLoggedHandlers.push(handler);
    return () => {
      const idx = this.qsoLoggedHandlers.indexOf(handler);
      if (idx >= 0) this.qsoLoggedHandlers.splice(idx, 1);
    };
  }

  onClear(handler: ClearHandler): () => void {
    this.clearHandlers.push(handler);
    return () => {
      const idx = this.clearHandlers.indexOf(handler);
      if (idx >= 0) this.clearHandlers.splice(idx, 1);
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
  // Lifecycle
  // --------------------------------------------------------------------------

  start(): void {
    if (this.socket) return;

    this.socket = createSocket("udp4");

    this.socket.on("message", (msg: Buffer, sender: RemoteInfo) => {
      try {
        this.handleDatagram(msg, sender);
      } catch (err) {
        this.emitError(err instanceof Error ? err : new Error(String(err)));
      }
    });

    this.socket.on("error", (err: Error) => {
      this.emitError(err);
    });

    this.socket.bind(this.port, "127.0.0.1");
  }

  stop(): void {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.statsPerInstance.clear();
    this.contexts.clear();
  }

  /** Returns decode statistics for all known instances */
  getStats(): Record<
    string,
    { decodesPerMinute: number; uniqueCallsigns: number }
  > {
    const result: Record<
      string,
      { decodesPerMinute: number; uniqueCallsigns: number }
    > = {};
    const now = Date.now();
    const oneMinuteAgo = now - 60_000;

    for (const [id, stats] of this.statsPerInstance) {
      const recentCount = stats.recentDecodes.filter(
        (t) => t > oneMinuteAgo,
      ).length;
      result[id] = {
        decodesPerMinute: recentCount,
        uniqueCallsigns: stats.uniqueCallsigns.size,
      };
    }

    return result;
  }

  // --------------------------------------------------------------------------
  // Datagram Handling
  // --------------------------------------------------------------------------

  /**
   * Replay obtains fresh Status: MessageClient.cpp:298-304 emits replay;
   * widgets/mainwindow.cpp:578,8966-8988 calls statusChanged(), whose line 2536
   * calls statusUpdate(). Source revision 2b9d65408debba3f3f2a6a34c8aa33b1308c0f21:
   * https://github.com/saitohirga/WSJT-X/blob/2b9d65408debba3f3f2a6a34c8aa33b1308c0f21/widgets/mainwindow.cpp#L8966
   * Rate-limit every path, including new WebSocket clients, to one request per
   * instance per NetworkMessage::pulse (15 seconds).
   */
  requestStatus(instanceId?: string): void {
    const now = performance.now();
    for (const [id, context] of this.contexts) {
      if (instanceId !== undefined && id !== instanceId) continue;
      if (!this.socket || !context.endpoint ||
          (context.lastReplay !== undefined && now - context.lastReplay < 15_000)) continue;
      const idBytes = Buffer.from(id, "utf8");
      const packet = Buffer.alloc(16 + idBytes.length);
      packet.writeUInt32BE(WSJTX_MAGIC, 0);
      packet.writeUInt32BE(context.endpoint.schema, 4);
      packet.writeUInt32BE(7, 8); // Replay, no fields after Id.
      packet.writeUInt32BE(idBytes.length, 12);
      idBytes.copy(packet, 16);
      context.lastReplay = now;
      // Replay emits historical decodes before fresh Status. Keep them out of
      // the live fan-out and statistics, even if the peer responds immediately.
      const previousSuppression = context.suppressReplayUntil;
      const suppressionUntil = now + 10_000;
      context.suppressReplayUntil = suppressionUntil;
      const rollbackSuppression = () => {
        // A late failure must not undo a newer request or a received Status.
        if (context.suppressReplayUntil === suppressionUntil) {
          context.suppressReplayUntil = previousSuppression;
        }
      };
      try {
        this.socket.send(packet, context.endpoint.port, context.endpoint.address, (error) => {
          if (error) {
            rollbackSuppression();
            this.emitError(error);
          }
        });
      } catch (error) {
        rollbackSuppression();
        throw error;
      }
    }
  }

  private handleDatagram(buf: Buffer, sender?: RemoteInfo): void {
    if (buf.length < 12) return; // too short for header

    const reader = new QDataStreamReader(buf);

    // Validate magic number
    const magic = reader.readUInt32();
    if (magic !== WSJTX_MAGIC) return;

    // Schema version
    const schema = reader.readUInt32();
    if (schema > WSJTX_SCHEMA_VERSION) {
      this.emitError(
        new Error(
          `WSJT-X schema version ${schema} exceeds expected ${WSJTX_SCHEMA_VERSION}; parsing may be unreliable`,
        ),
      );
      if (schema > WSJTX_SCHEMA_VERSION + 1) return;
    }

    // Message type
    const msgType = reader.readUInt32();

    // Instance ID
    const instanceId = reader.readUtf8() ?? "WSJT-X";

    const now = performance.now();
    for (const [id, context] of this.contexts) {
      if (now - context.lastSeen >= 120_000 || now < context.lastSeen) {
        this.contexts.delete(id);
        this.statsPerInstance.delete(id);
      }
    }
    const context: WSJTXContext = this.contexts.get(instanceId) ?? { lastSeen: now };
    if (now - context.lastSeen >= 30_000) context.status = undefined;
    if (sender && sender.address.startsWith("127.") && sender.port > 0) {
      context.endpoint = { address: sender.address, port: sender.port, schema: Math.min(schema, WSJTX_SCHEMA_VERSION) };
    }
    context.lastSeen = now;
    // Keep active instances in recency order with a bounded context cache.
    this.contexts.delete(instanceId);
    this.contexts.set(instanceId, context);
    if (this.contexts.size > 64) {
      const oldest = this.contexts.keys().next().value!;
      this.contexts.delete(oldest);
      this.statsPerInstance.delete(oldest);
    }

    switch (msgType) {
      case WSJTXMessageType.Heartbeat:
        // Forward presence separately; an unchanged QSO need not emit Status.
        if (!context.status) this.requestStatus(instanceId);
        for (const handler of this.heartbeatHandlers) handler(instanceId);
        break;

      case WSJTXMessageType.Close:
        this.contexts.delete(instanceId);
        this.statsPerInstance.delete(instanceId);
        break;

      case WSJTXMessageType.Status:
        this.parseStatus(reader, instanceId);
        break;

      case WSJTXMessageType.Decode:
        this.parseDecode(reader, instanceId);
        break;

      case WSJTXMessageType.Clear:
        this.parseClear(reader, instanceId);
        break;

      case WSJTXMessageType.QSOLogged:
        this.parseQSOLogged(reader, instanceId);
        break;

      case WSJTXMessageType.LoggedADIF:
        this.parseLoggedADIF(reader, instanceId);
        break;

      default:
        // Unknown or unhandled message type — silently ignore
        break;
    }
  }

  // --------------------------------------------------------------------------
  // Message Parsers
  // --------------------------------------------------------------------------

  private parseStatus(reader: QDataStreamReader, instanceId: string): void {
    const dialFrequency = this.readUInt64(reader); // QDataStream encodes as uint64
    const mode = reader.readUtf8() ?? "";
    const dxCall = reader.readUtf8();
    reader.readUtf8(); // report — skip
    reader.readUtf8(); // tx mode — skip
    const txEnabled = reader.readBool();
    reader.readBool(); // transmitting — skip
    const decoding = reader.readBool();
    const rxDF = reader.readUInt32();
    const txDF = reader.readUInt32();
    reader.readUtf8(); // DE call — skip
    reader.readUtf8(); // DE grid — skip
    const dxGrid = reader.readUtf8();

    const status: WSJTXStatus = {
      frequency: dialFrequency,
      mode,
      dxCall: dxCall ?? undefined,
      dxGrid: dxGrid ?? undefined,
      txEnabled,
      decoding,
      rxDF,
      txDF,
    };

    const context = this.contexts.get(instanceId);
    if (context) {
      context.status = status;
      context.suppressReplayUntil = undefined;
    }

    for (const handler of this.statusHandlers) {
      try {
        handler(status, instanceId);
      } catch {
        /* swallow */
      }
    }
  }

  private parseDecode(reader: QDataStreamReader, instanceId: string): void {
    const isNew = reader.readBool();
    const context = this.contexts.get(instanceId);
    if (context?.suppressReplayUntil !== undefined) {
      if (performance.now() >= context.suppressReplayUntil) {
        context.suppressReplayUntil = undefined;
      } else if (!isNew) {
        return;
      }
    }
    const time = reader.readQTime();
    const snr = reader.readInt32();
    const deltaTime = reader.readDouble();
    const deltaFrequency = reader.readUInt32();
    const mode = reader.readUtf8() ?? "";
    const message = reader.readUtf8() ?? "";
    const lowConfidence = reader.readBool();
    const offAir = reader.remaining > 0 ? reader.readBool() : false;
    const status = this.contexts.get(instanceId)?.status;
    const hasDial = isNew && !offAir && status && Number.isSafeInteger(status.frequency) && status.frequency > 0;

    // Extract callsign and grid from the FT8/FT4 message text
    const { callsign, grid } = extractCallInfo(message);

    // Track statistics
    if (!this.statsPerInstance.has(instanceId)) {
      this.statsPerInstance.set(instanceId, createDecodeStats());
    }
    recordDecode(this.statsPerInstance.get(instanceId)!, callsign);

    const decode: WSJTXDecode = {
      receivedAt: Date.now(),
      offAir,
      ...(hasDial ? { dialFrequencyHz: status.frequency, dialMode: status.mode } : {}),
      isNew,
      time,
      snr,
      deltaTime,
      deltaFrequency,
      mode,
      message,
      lowConfidence,
      callsign,
      grid,
    };

    for (const handler of this.decodeHandlers) {
      try {
        handler(decode, instanceId);
      } catch {
        /* swallow */
      }
    }
  }

  private parseClear(reader: QDataStreamReader, instanceId: string): void {
    // Optional window field (added in later schema versions)
    let window: string | undefined;
    try {
      if (reader.remaining >= 1) {
        const windowId = reader.readUInt8();
        window =
          windowId === 0
            ? "band_activity"
            : windowId === 1
              ? "rx_frequency"
              : undefined;
      }
    } catch {
      // older WSJT-X versions may not include the window field
    }

    for (const handler of this.clearHandlers) {
      try {
        handler(window, instanceId);
      } catch {
        /* swallow */
      }
    }
  }

  private parseQSOLogged(reader: QDataStreamReader, instanceId: string): void {
    const dateTimeOff = this.readQDateTime(reader);
    const callsign = reader.readUtf8() ?? "";
    const grid = reader.readUtf8();
    const dialFrequency = Number(this.readUInt64(reader));
    const mode = reader.readUtf8() ?? "";
    const reportSent = reader.readUtf8() ?? "";
    const reportReceived = reader.readUtf8() ?? "";
    const txPower = reader.readUtf8() ?? "";
    const comments = reader.readUtf8() ?? "";
    reader.readUtf8(); // op name — skip
    this.readQDateTime(reader); // dateTimeOn — skip

    const qso: WSJTXQSOLogged = {
      callsign,
      grid: grid ?? undefined,
      frequency: dialFrequency,
      mode,
      reportSent,
      reportReceived,
      txPower,
      comments,
      timestamp: dateTimeOff.toISOString(),
    };

    for (const handler of this.qsoLoggedHandlers) {
      try {
        handler(qso, instanceId);
      } catch {
        /* swallow */
      }
    }
  }

  private parseLoggedADIF(reader: QDataStreamReader, instanceId: string): void {
    const adifRecord = reader.readUtf8();

    // We emit this as a QSO logged event with just the ADIF record
    // Parse basic fields from ADIF
    const callsign = extractAdifField(adifRecord, "CALL") ?? "";
    const grid = extractAdifField(adifRecord, "GRIDSQUARE");
    const freqStr = extractAdifField(adifRecord, "FREQ");
    const mode = extractAdifField(adifRecord, "MODE") ?? "";

    const frequency = freqStr ? parseFloat(freqStr) * 1_000_000 : undefined;
    if (frequency === undefined || isNaN(frequency)) {
      this.emitError(
        new Error(
          `LoggedADIF: missing or invalid FREQ field for callsign '${callsign}'`,
        ),
      );
    }

    const qso: WSJTXQSOLogged = {
      callsign,
      grid: grid ?? undefined,
      frequency: frequency !== undefined && !isNaN(frequency) ? frequency : 0,
      mode,
      reportSent: extractAdifField(adifRecord, "RST_SENT") ?? "",
      reportReceived: extractAdifField(adifRecord, "RST_RCVD") ?? "",
      txPower: extractAdifField(adifRecord, "TX_PWR") ?? "",
      comments: extractAdifField(adifRecord, "COMMENT") ?? "",
      timestamp: new Date().toISOString(),
      adifRecord: adifRecord ?? undefined,
    };

    for (const handler of this.qsoLoggedHandlers) {
      try {
        handler(qso, instanceId);
      } catch {
        /* swallow */
      }
    }
  }

  // --------------------------------------------------------------------------
  // QDataStream Helpers
  // --------------------------------------------------------------------------

  /**
   * Read a uint64 from the stream. JavaScript doesn't have native uint64
   * support, so we read as two uint32 values and combine.
   * Frequencies fit comfortably in Number's safe integer range.
   */
  private readUInt64(reader: QDataStreamReader): number {
    const high = reader.readUInt32();
    const low = reader.readUInt32();
    return high * 0x100000000 + low;
  }

  /**
   * Read a QDateTime from the stream.
   * Format: int64 Julian Day Number + uint32 ms since midnight + uint8 timespec
   */
  private readQDateTime(reader: QDataStreamReader): Date {
    const julianHigh = reader.readInt32();
    const julianLow = reader.readUInt32();
    const julianDay = julianHigh * 0x100000000 + julianLow;
    const msFromMidnight = reader.readUInt32();
    reader.readUInt8(); // timeSpec — skip

    // Convert Julian Day Number to Unix timestamp
    // JDN 2440588 = January 1, 1970 (the integer JDN for the Unix epoch date)
    const unixDays = julianDay - 2440588;
    const ms = unixDays * 86400000 + msFromMidnight;
    return new Date(ms);
  }

  // --------------------------------------------------------------------------
  // Event Emission
  // --------------------------------------------------------------------------

  private emitError(error: Error): void {
    for (const handler of this.errorHandlers) {
      try {
        handler(error);
      } catch {
        /* swallow */
      }
    }
  }
}

// ============================================================================
// ADIF Field Extraction Helper
// ============================================================================

function extractAdifField(adif: string | null, field: string): string | null {
  if (!adif) return null;
  const regex = new RegExp(`<${field}:\\d+(?::[^>]*)?>([^<]*)`, "i");
  const match = adif.match(regex);
  return match ? match[1].trim() : null;
}
