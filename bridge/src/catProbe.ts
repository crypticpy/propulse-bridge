/**
 * ProPulse Bridge — identify Kenwood, Elecraft and Yaesu radios on USB (#5012).
 *
 * Icom radios are found by `discovery.ts` (CI-V). The ASCII-CAT families
 * answer `ID;` with a number that names the model. This module asks only
 * questions that read: `ID;`, then for Elecraft (which answers the TS-570's
 * ID, 017) `OM;` and `K2;`. Nothing it sends changes the radio's state.
 *
 * The ID tables follow Hamlib 4.6.5, which probes the same way:
 * `rigs/kenwood/kenwood.c` (kenwood_id_list, probe_kenwood),
 * `rigs/kenwood/elecraft.c` (the OM flags) and `rigs/yaesu/newcat.c`
 * (nc_rigid_e). Hamlib model numbers are from `rigctl -l` (Hamlib 4.6.5).
 */

import { SerialPort } from "serialport";
import "./serialportPoller.js";
import { portKey } from "./toolPath.js";

export type CatFamily = "kenwood" | "elecraft" | "yaesu";

export interface CatRadio {
  /** Serial port path */
  port: string;
  family: CatFamily;
  /** "TS-590SG", "FT-991A", "KX3" */
  model: string;
  /** Hamlib model number to start rigctld with (#5011) */
  hamlibModel: number;
  /** The baud rate the radio answered at */
  baud: number;
}

interface CatModel {
  model: string;
  hamlibModel: number;
}

/** Kenwood `IDnnn;` → model (Hamlib kenwood_id_list). */
const KENWOOD_IDS: Record<number, CatModel> = {
  1: { model: "TS-940S", hamlibModel: 2011 },
  2: { model: "TS-811", hamlibModel: 2008 },
  3: { model: "TS-711", hamlibModel: 2006 },
  4: { model: "TS-440S", hamlibModel: 2002 },
  5: { model: "R-5000", hamlibModel: 2015 },
  // The TS-680S also answers 006; Hamlib reads it as the TS-140S.
  6: { model: "TS-140S", hamlibModel: 2025 },
  7: { model: "TS-790", hamlibModel: 2007 },
  8: { model: "TS-950S", hamlibModel: 2012 },
  9: { model: "TS-850", hamlibModel: 2009 },
  10: { model: "TS-450S", hamlibModel: 2003 },
  11: { model: "TS-690S", hamlibModel: 2005 },
  12: { model: "TS-950SDX", hamlibModel: 2013 },
  13: { model: "TS-50S", hamlibModel: 2001 },
  15: { model: "TS-870S", hamlibModel: 2010 },
  16: { model: "TRC-80", hamlibModel: 2030 },
  17: { model: "TS-570D", hamlibModel: 2004 },
  18: { model: "TS-570S", hamlibModel: 2016 },
  19: { model: "TS-2000", hamlibModel: 2014 },
  20: { model: "TS-480", hamlibModel: 2028 },
  21: { model: "TS-590S", hamlibModel: 2031 },
  22: { model: "TS-990S", hamlibModel: 2039 },
  23: { model: "TS-590SG", hamlibModel: 2037 },
  24: { model: "TS-890S", hamlibModel: 2041 },
};

/**
 * Yaesu `IDnnnn;` → model (Hamlib nc_rigid_e). A variant Hamlib drives
 * with its family's backend (FT-991A, FT-2000D) takes that model number.
 */
const YAESU_IDS: Record<number, CatModel> = {
  101: { model: "FTDX-9000D", hamlibModel: 1030 },
  102: { model: "FTDX-9000 Contest", hamlibModel: 1030 },
  103: { model: "FTDX-9000MP", hamlibModel: 1030 },
  135: { model: "FT-891", hamlibModel: 1036 },
  241: { model: "FT-450", hamlibModel: 1046 },
  244: { model: "FT-450D", hamlibModel: 1046 },
  251: { model: "FT-2000", hamlibModel: 1029 },
  252: { model: "FT-2000D", hamlibModel: 1029 },
  310: { model: "FT-950", hamlibModel: 1028 },
  362: { model: "FTDX-5000", hamlibModel: 1032 },
  460: { model: "FTDX-3000", hamlibModel: 1037 },
  462: { model: "FTDX-3000DM", hamlibModel: 1037 },
  570: { model: "FT-991", hamlibModel: 1035 },
  583: { model: "FTDX-1200", hamlibModel: 1034 },
  670: { model: "FT-991A", hamlibModel: 1035 },
  681: { model: "FTDX-101D", hamlibModel: 1040 },
  682: { model: "FTDX-101MP", hamlibModel: 1044 },
  761: { model: "FTDX-10", hamlibModel: 1042 },
  800: { model: "FT-710", hamlibModel: 1049 },
};

const ELECRAFT: Record<"K2" | "K3" | "K3S" | "KX2" | "KX3" | "K4", CatModel> = {
  K2: { model: "K2", hamlibModel: 2021 },
  K3: { model: "K3", hamlibModel: 2029 },
  K3S: { model: "K3S", hamlibModel: 2043 },
  KX2: { model: "KX2", hamlibModel: 2044 },
  KX3: { model: "KX3", hamlibModel: 2045 },
  K4: { model: "K4", hamlibModel: 2047 },
};

/** The ID number Elecraft radios share with the Kenwood TS-570D. */
const ELECRAFT_SHARED_ID = 17;

/** The number in an `ID;` reply ("ID019;" → 19, "ID0570;" → 570), or null. */
export function parseCatId(reply: string): number | null {
  const match = /^ID(\d{3,4});$/.exec(reply.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Which Elecraft an `OM;` reply comes from, by the option flags Hamlib's
 * elecraft.c reads: S and 4 → K4; a 0 at index 13 → KX2 ('1' next) or KX3
 * ('2' next); R → K3S; otherwise K3. Null when the reply is not an OM.
 */
export function elecraftFromOm(reply: string): CatModel | null {
  const om = reply.trim().replace(/;$/, "");
  if (!om.startsWith("OM")) return null;
  if (om.includes("S") && om.includes("4")) return ELECRAFT.K4;
  if (om[13] === "0") {
    if (om[14] === "1") return ELECRAFT.KX2;
    if (om[14] === "2") return ELECRAFT.KX3;
  }
  return om.includes("R") ? ELECRAFT.K3S : ELECRAFT.K3;
}

/** One open serial line: write a command, read up to the next ';'. */
export interface CatLink {
  ask(command: string, timeoutMs: number): Promise<string | null>;
  close(): Promise<void>;
}

/** Opens a port at a baud rate; null when it cannot be opened. */
export type CatLinkOpener = (
  port: string,
  baud: number,
) => Promise<CatLink | null>;

/** Baud rates tried, most common first (radios ship at 4800–38400). */
export const CAT_BAUDS = [38400, 9600, 4800, 19200, 57600, 115200];
/** How long one question may wait for its answer. */
export const CAT_ASK_MS = 300;

/** Identify the radio on one port, or null when no ASCII-CAT radio answers. */
export async function probeCatPort(
  port: string,
  open: CatLinkOpener,
  bauds: readonly number[] = CAT_BAUDS,
  askMs = CAT_ASK_MS,
): Promise<CatRadio | null> {
  for (const baud of bauds) {
    const link = await open(port, baud);
    if (!link) return null;
    try {
      const id = parseCatId((await link.ask("ID;", askMs)) ?? "");
      if (id === null) continue;
      const found = await identify(link, id, askMs);
      return found ? { port, baud, ...found } : null;
    } finally {
      await link.close();
    }
  }
  return null;
}

async function identify(
  link: CatLink,
  id: number,
  askMs: number,
): Promise<({ family: CatFamily } & CatModel) | null> {
  if (id === ELECRAFT_SHARED_ID) {
    const om = elecraftFromOm((await link.ask("OM;", askMs)) ?? "");
    if (om) return { family: "elecraft", ...om };
    // A K2 has no OM; it answers K2; with its extension level ("K20;").
    if (/^K2\d;$/.test(((await link.ask("K2;", askMs)) ?? "").trim())) {
      return { family: "elecraft", ...ELECRAFT.K2 };
    }
  }
  // Kenwood IDs stop at 024; Yaesu's start at 101.
  const kenwood = KENWOOD_IDS[id];
  if (kenwood) return { family: "kenwood", ...kenwood };
  const yaesu = YAESU_IDS[id];
  if (yaesu) return { family: "yaesu", ...yaesu };
  return null;
}

// ----------------------------------------------------------------------------
// Real serial ports
// ----------------------------------------------------------------------------

/**
 * Open a port for probing. DTR and RTS are dropped at once, because a radio
 * set up for RTS or DTR keying would otherwise transmit while it is asked
 * its ID.
 */
export const openSerialCatLink: CatLinkOpener = (port, baud) =>
  new Promise((resolve) => {
    const serial = new SerialPort({
      path: port,
      baudRate: baud,
      stopBits: 2,
      rtscts: false,
      hupcl: false,
      autoOpen: false,
    });
    serial.open((err) => {
      if (err) {
        resolve(null);
        return;
      }
      serial.set({ dtr: false, rts: false }, () => {
        let buffer = "";
        let waiting: ((reply: string | null) => void) | null = null;
        serial.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("latin1");
          const end = buffer.indexOf(";");
          if (end >= 0 && waiting) {
            const reply = buffer.slice(0, end + 1);
            buffer = buffer.slice(end + 1);
            const done = waiting;
            waiting = null;
            done(reply);
          }
        });
        serial.on("error", () => waiting?.(null));
        resolve({
          ask: (command, timeoutMs) =>
            new Promise((answer) => {
              buffer = "";
              const timer = setTimeout(() => {
                waiting = null;
                answer(null);
              }, timeoutMs);
              waiting = (reply) => {
                clearTimeout(timer);
                answer(reply);
              };
              serial.write(command);
            }),
          close: () =>
            new Promise((closed) => {
              if (!serial.isOpen) closed();
              else serial.close(() => closed());
            }),
        });
      });
    });
  });

/**
 * Probe every USB serial port not already claimed by an Icom radio (or by
 * the radio the bridge is connected to), one at
 * a time (a serial port has one user). Ports without a USB vendor ID (the
 * motherboard's ttyS0–31) are skipped: no radio sits there and probing 32
 * of them at six bauds would take minutes.
 */
/**
 * USB vendors of the serial chips in Kenwood, Elecraft and Yaesu radios and
 * their CAT cables: FTDI, Silicon Labs (CP210x, in the TS-590/890 and the
 * FT-991A/FTDX10), Prolific and WCH (CH340). Anything else on USB, such as an
 * Arduino or a GPS, is never opened: opening a port can reset an Arduino.
 */
const CAT_USB_VENDORS = new Set(["0403", "10C4", "067B", "1A86"]);

/** The fields of `SerialPort.list()` the scan reads. */
export interface CatPortInfo {
  path: string;
  vendorId?: string;
  serialNumber?: string;
}

/** What else on the bridge may hold a serial port when a scan runs. */
export interface CatPortHolders {
  /** Icom radios the same scan found */
  icomRadios: readonly { port: string }[];
  /** The port of a connected `icom-serial` rig */
  activeIcomPort?: string;
  /** The bridge-run rigctld (#5011) */
  hamlib?: { heldPorts(): string[] };
  /** The bridge-run rotctld (#5063) */
  rotator?: { heldPorts(): string[] };
}

/** Ports the CAT scan must leave alone. */
export function catScanSkipPorts(holders: CatPortHolders): string[] {
  const skip = holders.icomRadios.map((radio) => radio.port);
  if (holders.activeIcomPort) skip.push(holders.activeIcomPort);
  // Opening rigctld's port would change its speed under it (#5280).
  skip.push(...(holders.hamlib?.heldPorts() ?? []));
  skip.push(...(holders.rotator?.heldPorts() ?? []));
  return skip;
}

export async function scanForCatRadios(
  skipPorts: readonly string[] = [],
  open: CatLinkOpener = openSerialCatLink,
  list: () => Promise<CatPortInfo[]> = () => SerialPort.list(),
): Promise<CatRadio[]> {
  const ports = await list();
  const skip = new Set(skipPorts.map(portKey));
  // A radio with two USB serial ports (the IC-7300MK2) has one serial
  // number; once one port is claimed, its sibling is the same radio.
  const claimedSerials = new Set(
    ports
      .filter((p) => skip.has(portKey(p.path)) && p.serialNumber)
      .map((p) => p.serialNumber),
  );
  const found: CatRadio[] = [];
  for (const port of ports) {
    if (skip.has(portKey(port.path))) continue;
    if (!CAT_USB_VENDORS.has(port.vendorId?.toUpperCase() ?? "")) continue;
    if (port.serialNumber && claimedSerials.has(port.serialNumber)) continue;
    const radio = await probeCatPort(port.path, open);
    if (radio) found.push(radio);
  }
  return found;
}
