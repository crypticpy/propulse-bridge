/**
 * CI-V Command Builders + Response Parsers
 *
 * High-level functions for constructing CI-V command frames and
 * parsing response data for all radio control operations.
 */

import {
  buildFrame,
  buildFrameWithSub,
  encodeBcdFrequency,
  decodeBcdFrequency,
  encodeBcdLevel,
  decodeBcdLevel,
  encodeBcdOffset,
  decodeBcdOffset,
  decodeBcdByte,
  type CivFrame,
} from "./codec.js";

import {
  CivCmd,
  CIV_MODE_TO_STRING,
  CIV_STRING_TO_MODE,
  CIV_LEVEL_SUB,
  CIV_FUNC_SUB,
  CIV_METER_SUB,
  CIV_VFO,
  CIV_SCOPE_SUB,
  CIV_TX_SUB,
  type CivAddress,
} from "./types.js";

// ─── Frequency ────────────────────────────────────────────────────────────────

/** Build: Read operating frequency */
export function readFrequency(addr: CivAddress): Buffer {
  return buildFrame(addr.radio, addr.controller, CivCmd.READ_FREQ);
}

/** Build: Set operating frequency */
export function setFrequency(addr: CivAddress, hz: number): Buffer {
  return buildFrame(
    addr.radio,
    addr.controller,
    CivCmd.SET_FREQ,
    encodeBcdFrequency(hz),
  );
}

/** Parse: Frequency response (cmd 0x03 echo or 0x05 echo) → Hz */
export function parseFrequencyResponse(frame: CivFrame): number | null {
  // Data is 5-byte BCD frequency
  if (frame.data.length < 5) return null;
  return decodeBcdFrequency(frame.data, 0);
}

// ─── Mode ─────────────────────────────────────────────────────────────────────

/** Build: Read operating mode */
export function readMode(addr: CivAddress): Buffer {
  return buildFrame(addr.radio, addr.controller, CivCmd.READ_MODE);
}

/** Build: Set operating mode (with optional filter width 1-3) */
export function setMode(
  addr: CivAddress,
  mode: string,
  filter?: number,
): Buffer {
  const modeByte =
    CIV_STRING_TO_MODE[mode.toUpperCase()] ??
    // An explicit CI-V mode byte, e.g. "17" for DV. Never a name: "DIGU" read
    // as hex is 0x0D, a mode nobody asked for.
    (/^[0-9a-f]{1,2}$/i.test(mode) ? parseInt(mode, 16) : undefined);
  if (modeByte === undefined) {
    throw new Error(`Unknown CI-V mode: ${mode}`);
  }
  const data =
    filter != null ? Buffer.from([modeByte, filter]) : Buffer.from([modeByte]);
  return buildFrame(addr.radio, addr.controller, CivCmd.SET_MODE, data);
}

/** Modes the radio can run with DATA on (1A 06), and the names for each. */
const DATA_MODE_NAMES: Record<string, string> = {
  "USB-D": "USB",
  PKTUSB: "USB",
  "DATA-U": "USB",
  DIGU: "USB",
  "LSB-D": "LSB",
  PKTLSB: "LSB",
  "DATA-L": "LSB",
  DIGL: "LSB",
  "FM-D": "FM",
  PKTFM: "FM",
  "AM-D": "AM",
  PKTAM: "AM",
};

/** The modes a DATA setting applies to; 1A 06 is refused in the rest. */
export const DATA_CAPABLE_MODES = new Set(["USB", "LSB", "FM", "AM"]);

/** "USB-D" (or PKTUSB, DATA-U, DIGU) → USB with DATA on; "CW" → CW, off. */
export function splitDataMode(mode: string): { base: string; data: boolean } {
  const upper = mode.toUpperCase();
  const base = DATA_MODE_NAMES[upper];
  return base ? { base, data: true } : { base: upper, data: false };
}

/** Build: Read DATA mode (1A 06) → data on/off and its filter */
export function readDataMode(addr: CivAddress): Buffer {
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.EXTENDED, 0x06);
}

/**
 * Build: Set DATA mode. On carries the filter (`1A 06 01 <fil>`); off must
 * be `1A 06 00 00`, since the radio refuses a filter byte with DATA off.
 */
export function setDataMode(
  addr: CivAddress,
  on: boolean,
  filter = 1,
): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.EXTENDED,
    0x06,
    Buffer.from(on ? [0x01, filter] : [0x00, 0x00]),
  );
}

/** Parse: DATA mode response (`1A 06 <d> <fil>`) → on/off */
export function parseDataModeResponse(frame: CivFrame): boolean | null {
  if (frame.subCommand !== 0x06 || frame.data.length < 2) return null;
  return frame.data[1] !== 0x00;
}

/** Parse: Mode response → { mode: string, filter: number } */
export function parseModeResponse(
  frame: CivFrame,
): { mode: string; filter: number } | null {
  if (frame.data.length < 1) return null;
  const modeByte = frame.data[0];
  const mode = CIV_MODE_TO_STRING[modeByte] ?? `0x${modeByte.toString(16)}`;
  const filter = frame.data.length >= 2 ? frame.data[1] : 1;
  return { mode, filter };
}

// ─── PTT ──────────────────────────────────────────────────────────────────────

/** Build: Read PTT state */
export function readPtt(addr: CivAddress): Buffer {
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.PTT, 0x00);
}

/** Build: Set PTT (true = TX, false = RX) */
export function setPtt(addr: CivAddress, on: boolean): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.PTT,
    0x00,
    Buffer.from([on ? 0x01 : 0x00]),
  );
}

/** Parse: PTT response → boolean */
export function parsePttResponse(frame: CivFrame): boolean | null {
  // sub 0x00, data[1] = 0x00 (RX) or 0x01 (TX)
  if (frame.data.length < 2) return null;
  return frame.data[1] !== 0x00;
}

// ─── Antenna tuner ────────────────────────────────────────────────────────────

/** The internal tuner's state as cmd 0x1C sub 0x01 reports it. */
export type CivTunerState = "off" | "on" | "tuning";

const TUNER_BYTE: Record<"off" | "on" | "tune", number> = {
  off: 0x00,
  on: 0x01,
  tune: 0x02,
};

/** Build: Read the internal antenna tuner state */
export function readTuner(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.PTT,
    CIV_TX_SUB.TUNER,
  );
}

/** Build: Tuner off, on (in line), or start a tune */
export function setTuner(
  addr: CivAddress,
  action: "off" | "on" | "tune",
): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.PTT,
    CIV_TX_SUB.TUNER,
    Buffer.from([TUNER_BYTE[action]]),
  );
}

/** Parse: tuner response → state; null for a byte the radio should not send */
export function parseTunerResponse(frame: CivFrame): CivTunerState | null {
  // sub 0x01, data[1] = 0x00 off, 0x01 on, 0x02 tuning
  if (frame.data.length < 2 || frame.data[0] !== CIV_TX_SUB.TUNER) return null;
  switch (frame.data[1]) {
    case 0x00:
      return "off";
    case 0x01:
      return "on";
    case 0x02:
      return "tuning";
    default:
      return null;
  }
}

// ─── VFO ──────────────────────────────────────────────────────────────────────

/** Build: Select VFO A or B */
export function setVfo(addr: CivAddress, vfo: "A" | "B"): Buffer {
  const sub = vfo === "A" ? CIV_VFO.A : CIV_VFO.B;
  return buildFrame(
    addr.radio,
    addr.controller,
    CivCmd.SET_VFO,
    Buffer.from([sub]),
  );
}

/** Build: VFO A=B (equalize) */
export function vfoEqual(addr: CivAddress): Buffer {
  return buildFrame(
    addr.radio,
    addr.controller,
    CivCmd.SET_VFO,
    Buffer.from([CIV_VFO.EQUAL]),
  );
}

/** Build: VFO swap */
export function vfoSwap(addr: CivAddress): Buffer {
  return buildFrame(
    addr.radio,
    addr.controller,
    CivCmd.SET_VFO,
    Buffer.from([CIV_VFO.SWAP]),
  );
}

// ─── Split ────────────────────────────────────────────────────────────────────

/** Build: Set split on/off */
export function setSplit(addr: CivAddress, on: boolean): Buffer {
  return buildFrame(
    addr.radio,
    addr.controller,
    CivCmd.SPLIT,
    Buffer.from([on ? 0x01 : 0x00]),
  );
}

/** Build: Read split state */
export function readSplit(addr: CivAddress): Buffer {
  return buildFrame(addr.radio, addr.controller, CivCmd.SPLIT);
}

/** Parse: Split response → boolean */
export function parseSplitResponse(frame: CivFrame): boolean | null {
  if (frame.data.length < 1) return null;
  return frame.data[0] !== 0x00;
}

// ─── Meters (cmd 0x15) ───────────────────────────────────────────────────────

/** Build: Read a named meter */
export function readMeter(addr: CivAddress, meter: string): Buffer {
  const sub = CIV_METER_SUB[meter.toUpperCase()];
  if (sub === undefined) throw new Error(`Unknown meter: ${meter}`);
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.METERS, sub);
}

/** Build: Read S-meter */
export function readSmeter(addr: CivAddress): Buffer {
  return readMeter(addr, "SMETER");
}

/** Build: Read RF power meter */
export function readPowerMeter(addr: CivAddress): Buffer {
  return readMeter(addr, "RFPOWER");
}

/** Build: Read SWR meter */
export function readSwrMeter(addr: CivAddress): Buffer {
  return readMeter(addr, "SWR");
}

/** Build: Read ALC meter */
export function readAlcMeter(addr: CivAddress): Buffer {
  return readMeter(addr, "ALC");
}

/**
 * Parse: Meter response → raw 0-241 value.
 * Caller is responsible for converting to appropriate unit.
 */
export function parseMeterResponse(frame: CivFrame): number | null {
  // sub(1) + 2-byte BCD value
  if (frame.data.length < 3) return null;
  return decodeBcdLevel(frame.data, 1);
}

// ─── Levels (cmd 0x14) ───────────────────────────────────────────────────────

/** Build: Read a named level */
export function readLevel(addr: CivAddress, name: string): Buffer {
  const sub = CIV_LEVEL_SUB[name.toUpperCase()];
  if (sub === undefined) throw new Error(`Unknown level: ${name}`);
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.LEVELS, sub);
}

/** Build: Set a named level (0-255) */
export function setLevel(
  addr: CivAddress,
  name: string,
  value: number,
): Buffer {
  const sub = CIV_LEVEL_SUB[name.toUpperCase()];
  if (sub === undefined) throw new Error(`Unknown level: ${name}`);
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.LEVELS,
    sub,
    encodeBcdLevel(value),
  );
}

/** Parse: Level response → 0-255 value */
export function parseLevelResponse(frame: CivFrame): number | null {
  // sub(1) + 2-byte BCD value
  if (frame.data.length < 3) return null;
  return decodeBcdLevel(frame.data, 1);
}

// ─── Functions (cmd 0x16) ─────────────────────────────────────────────────────

/** Build: Read a named function state */
export function readFunction(addr: CivAddress, name: string): Buffer {
  const sub = CIV_FUNC_SUB[name.toUpperCase()];
  if (sub === undefined) throw new Error(`Unknown function: ${name}`);
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.FUNCTIONS, sub);
}

/** Build: Set a named function on/off */
export function setFunction(
  addr: CivAddress,
  name: string,
  on: boolean,
): Buffer {
  const sub = CIV_FUNC_SUB[name.toUpperCase()];
  if (sub === undefined) throw new Error(`Unknown function: ${name}`);
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.FUNCTIONS,
    sub,
    Buffer.from([on ? 0x01 : 0x00]),
  );
}

/** Parse: Function response → boolean */
export function parseFunctionResponse(frame: CivFrame): boolean | null {
  // sub(1) + on/off(1)
  if (frame.data.length < 2) return null;
  return frame.data[1] !== 0x00;
}

// ─── AGC ──────────────────────────────────────────────────────────────────────

/**
 * Build: Set AGC mode.
 * CI-V AGC function (0x16, sub 0x12):
 *   0x00 = off (FAST on some radios), 0x01 = FAST, 0x02 = MID, 0x03 = SLOW
 *
 * We map from our convention (0=OFF, 1=FAST, 2=MED, 3=SLOW).
 */
export function setAgc(addr: CivAddress, mode: number): Buffer {
  // Map mode to CI-V value
  const civValue = Math.max(0, Math.min(3, mode));
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.FUNCTIONS,
    CIV_FUNC_SUB.AGC,
    Buffer.from([civValue]),
  );
}

/** Parse: AGC response → mode number */
export function parseAgcResponse(frame: CivFrame): number | null {
  if (frame.data.length < 2) return null;
  return frame.data[1];
}

// ─── RIT / XIT (cmd 0x21) ────────────────────────────────────────────────────

/**
 * RIT/XIT offset register (21 00): 2 BCD bytes, low pair first, then a sign
 * byte (01 = minus). RIT and delta-TX share it. Radios refuse 21 03 with NG
 * (recorded from an IC-7300MK2, `fixtures/ic7300mk2-civ-rit-keyer.json`).
 */
const RIT_XIT_OFFSET_SUB = 0x00;

/**
 * Build: Set RIT on/off with optional offset. One frame per setting, in
 * order, so each is acknowledged on its own.
 */
export function setRit(
  addr: CivAddress,
  enabled: boolean,
  offsetHz?: number,
): Buffer[] {
  return ritXitFrames(addr, 0x01, enabled, offsetHz);
}

/** Build: Set XIT (delta-TX) on/off with optional offset (shared register) */
export function setXit(
  addr: CivAddress,
  enabled: boolean,
  offsetHz?: number,
): Buffer[] {
  return ritXitFrames(addr, 0x02, enabled, offsetHz);
}

function ritXitFrames(
  addr: CivAddress,
  enableSub: number,
  enabled: boolean,
  offsetHz?: number,
): Buffer[] {
  const frames = [
    buildFrameWithSub(
      addr.radio,
      addr.controller,
      CivCmd.RIT_XIT,
      enableSub,
      Buffer.from([enabled ? 0x01 : 0x00]),
    ),
  ];
  if (offsetHz !== undefined) {
    frames.push(
      buildFrameWithSub(
        addr.radio,
        addr.controller,
        CivCmd.RIT_XIT,
        RIT_XIT_OFFSET_SUB,
        encodeBcdOffset(offsetHz),
      ),
    );
  }
  return frames;
}

/** Build: Read RIT state */
export function readRit(addr: CivAddress): Buffer {
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.RIT_XIT, 0x01);
}

/** Build: Read XIT state */
export function readXit(addr: CivAddress): Buffer {
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.RIT_XIT, 0x02);
}

/** Build: Read RIT/XIT offset */
export function readRitXitOffset(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.RIT_XIT,
    RIT_XIT_OFFSET_SUB,
  );
}

/** Parse: RIT/XIT enable response → boolean */
export function parseRitXitEnableResponse(frame: CivFrame): boolean | null {
  if (frame.data.length < 2) return null;
  return frame.data[1] !== 0x00;
}

/** Parse: RIT/XIT offset response → Hz (signed) */
export function parseRitXitOffsetResponse(frame: CivFrame): number | null {
  // sub(1) + 3-byte BCD offset
  if (frame.data.length < 4) return null;
  return decodeBcdOffset(frame.data, 1);
}

// ─── CW Speed ─────────────────────────────────────────────────────────────────

/** The keyer speed level (14 0C) runs 0-255 for 6-48 WPM. */
const KEYER_MIN_WPM = 6;
const KEYER_MAX_WPM = 48;

/** CW keyer speed level (0-255) → WPM */
export function keyerLevelToWpm(level: number): number {
  return Math.round(
    KEYER_MIN_WPM + (level * (KEYER_MAX_WPM - KEYER_MIN_WPM)) / 255,
  );
}

/** WPM → CW keyer speed level (0-255), clamped to the radio's 6-48 WPM */
export function wpmToKeyerLevel(wpm: number): number {
  const clamped = Math.max(KEYER_MIN_WPM, Math.min(KEYER_MAX_WPM, wpm));
  return Math.round(
    ((clamped - KEYER_MIN_WPM) * 255) / (KEYER_MAX_WPM - KEYER_MIN_WPM),
  );
}

/** Build: Set CW keyer speed in WPM */
export function setCwSpeed(addr: CivAddress, wpm: number): Buffer {
  return setLevel(addr, "KEYSPD", wpmToKeyerLevel(wpm));
}

/** Build: Read CW keyer speed */
export function readCwSpeed(addr: CivAddress): Buffer {
  return readLevel(addr, "KEYSPD");
}

// ─── IF Shift ─────────────────────────────────────────────────────────────────

/** Build: Set IF shift in Hz */
export function setIfShift(addr: CivAddress, hz: number): Buffer {
  // IF shift uses level sub 0x07, value 0-255 where 128 = center
  // Convert from Hz to 0-255 scale: 0 = -1200Hz, 128 = 0Hz, 255 = +1200Hz
  const normalized = Math.round(((hz + 1200) / 2400) * 255);
  return setLevel(addr, "IF_SHIFT", normalized);
}

/** Build: Read IF shift */
export function readIfShift(addr: CivAddress): Buffer {
  return readLevel(addr, "IF_SHIFT");
}

/**
 * Parse IF shift level response → Hz.
 * Level 0-255 maps to -1200Hz to +1200Hz, with 128 = 0Hz.
 */
export function parseIfShiftResponse(raw: number): number {
  return Math.round((raw / 255) * 2400 - 1200);
}

// ─── Scope / Waterfall ────────────────────────────────────────────────────────

/** Build: Enable scope display (0x27 0x10 0x01) */
export function startScope(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.SCOPE_CTRL,
    CIV_SCOPE_SUB.ON,
    Buffer.from([0x01]),
  );
}

/** Build: Disable scope display (0x27 0x10 0x00) */
export function stopScope(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.SCOPE_CTRL,
    CIV_SCOPE_SUB.ON,
    Buffer.from([0x00]),
  );
}

/** Build: Enable scope CI-V data output (0x27 0x11 0x01) — streams wave data over serial */
export function startScopeDataOutput(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.SCOPE_CTRL,
    CIV_SCOPE_SUB.DATA_OUTPUT,
    Buffer.from([0x01]),
  );
}

/** Build: Disable scope CI-V data output (0x27 0x11 0x00) */
export function stopScopeDataOutput(addr: CivAddress): Buffer {
  return buildFrameWithSub(
    addr.radio,
    addr.controller,
    CivCmd.SCOPE_CTRL,
    CIV_SCOPE_SUB.DATA_OUTPUT,
    Buffer.from([0x00]),
  );
}

/** Build: Read the scope display (0x27 0x10) or data output (0x27 0x11) setting */
export function readScopeSetting(
  addr: CivAddress,
  sub: typeof CIV_SCOPE_SUB.ON | typeof CIV_SCOPE_SUB.DATA_OUTPUT,
): Buffer {
  return buildFrameWithSub(addr.radio, addr.controller, CivCmd.SCOPE_CTRL, sub);
}

/** Parse: 0x27 0x10 / 0x27 0x11 read → on (true) or off */
export function parseScopeSettingResponse(frame: CivFrame): boolean | null {
  if (frame.data.length < 2) return null;
  return frame.data[1] !== 0x00;
}

// ─── Antenna ──────────────────────────────────────────────────────────────────

/**
 * Build: Set antenna port.
 * Uses extended command (0x1A sub 0x00) for antenna selection on some models,
 * or the simple approach of function toggle. Model-dependent.
 * For IC-7300: not applicable (single antenna port).
 * For IC-9700/7610: uses cmd 0x12 (ANT select).
 */
export function setAntenna(addr: CivAddress, port: number): Buffer {
  // Generic approach: send cmd 0x12 with port index
  return buildFrame(
    addr.radio,
    addr.controller,
    0x12,
    Buffer.from([port & 0xff]),
  );
}

// ─── Broadcast Query ──────────────────────────────────────────────────────────

/**
 * Build: Broadcast read-frequency to discover the radio's CI-V address.
 * Send to address 0x00; any radio on the bus will respond with its address
 * in the "from" field.
 */
export function broadcastReadFrequency(controllerAddr: number): Buffer {
  return buildFrame(0x00, controllerAddr, CivCmd.READ_FREQ);
}

// ─── Scope Data Parsing Helpers ───────────────────────────────────────────────

/**
 * Parse scope wave data header (sequence 1).
 * Returns null if the data is too short.
 */
export function parseScopeHeader(scopeData: Buffer): {
  scopeIndex: number;
  seq: number;
  seqMax: number;
  scopeMode: number;
  startFreqHz: number;
  endFreqHz: number;
} | null {
  if (scopeData.length < 15) return null;
  return {
    scopeIndex: scopeData[0],
    seq: decodeBcdByte(scopeData[1]),
    seqMax: decodeBcdByte(scopeData[2]),
    scopeMode: scopeData[3],
    startFreqHz: decodeBcdFrequency(scopeData, 4),
    endFreqHz: decodeBcdFrequency(scopeData, 9),
  };
}

/**
 * Parse scope wave data pixel sequence (seq 2..N).
 * Returns pixel bytes starting at offset 3.
 */
export function parseScopePixels(scopeData: Buffer): {
  scopeIndex: number;
  seq: number;
  seqMax: number;
  pixels: Uint8Array;
} | null {
  if (scopeData.length < 4) return null;
  return {
    scopeIndex: scopeData[0],
    seq: decodeBcdByte(scopeData[1]),
    seqMax: decodeBcdByte(scopeData[2]),
    pixels: new Uint8Array(scopeData.subarray(3)),
  };
}
