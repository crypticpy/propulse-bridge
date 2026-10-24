import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  elecraftFromOm,
  parseCatId,
  probeCatPort,
  scanForCatRadios,
  type CatLink,
  type CatLinkOpener,
} from "./catProbe.js";

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/fixtures",
);
/** Replies recorded from Hamlib 4.6.5's simulators (see the fixture's note). */
const SIM = (
  JSON.parse(
    readFileSync(path.join(FIXTURES, "cat-sim-replies.json"), "utf-8"),
  ) as { replies: Record<string, Record<string, string>> }
).replies;

/**
 * A port that answers from a reply table, only at `baud`; a command with no
 * reply (or "") times out, as the simulators did.
 */
function replayPort(replies: Record<string, string>, baud: number) {
  const asked: Array<{ baud: number; command: string }> = [];
  const open: CatLinkOpener = async (_port, at) => {
    const link: CatLink = {
      ask: async (command) => {
        asked.push({ baud: at, command });
        return at === baud && replies[command] ? replies[command] : null;
      },
      close: async () => {},
    };
    return link;
  };
  return { open, asked };
}

test("ID replies: three-digit Kenwood, four-digit Yaesu, and nothing else", () => {
  assert.equal(parseCatId("ID019;"), 19);
  assert.equal(parseCatId("ID0570;"), 570);
  assert.equal(parseCatId(SIM.simft991["ID;"]), 460);
  assert.equal(parseCatId("?;"), null);
  assert.equal(parseCatId("ID;"), null);
  assert.equal(parseCatId(""), null);
});

test("a Kenwood answers ID; and is named from Hamlib's table", async () => {
  // simkenwood answers ID024, the TS-890S's number.
  const { open } = replayPort(SIM.simkenwood, 9600);
  assert.deepEqual(await probeCatPort("/dev/ttyUSB0", open, [38400, 9600], 5), {
    port: "/dev/ttyUSB0",
    baud: 9600,
    family: "kenwood",
    model: "TS-890S",
    hamlibModel: 2041,
  });
});

test("a Yaesu's four-digit ID is read as Yaesu, not Kenwood", async () => {
  // simft991 answers ID460 (the FTDX-3000's number); a real FT-991A says ID0670.
  const sim = replayPort(SIM.simft991, 38400);
  assert.deepEqual(await probeCatPort("COM4", sim.open, [38400], 5), {
    port: "COM4",
    baud: 38400,
    family: "yaesu",
    model: "FTDX-3000",
    hamlibModel: 1037,
  });
  const real = replayPort({ "ID;": "ID0670;" }, 38400);
  assert.equal(
    (await probeCatPort("COM4", real.open, [38400], 5))?.model,
    "FT-991A",
  );
});

test("an Elecraft (ID 017) is told apart by OM; and K2;", async () => {
  // Elecraft radios answer ID; with 017, the TS-570D's number (Hamlib
  // kenwood.c); the OM and K2 replies are simelecraft's.
  const k4 = replayPort(
    { "ID;": "ID017;", "OM;": SIM.simelecraft["OM;"] },
    4800,
  );
  assert.equal((await probeCatPort("p", k4.open, [4800], 5))?.model, "K4");

  const k2 = replayPort(
    { "ID;": "ID017;", "K2;": SIM.simelecraft["K2;"] },
    4800,
  );
  const found = await probeCatPort("p", k2.open, [4800], 5);
  assert.deepEqual(found && [found.family, found.model, found.hamlibModel], [
    "elecraft",
    "K2",
    2021,
  ]);

  // A real TS-570D answers 017 too, and neither OM; nor K2;.
  const ts570 = replayPort({ "ID;": "ID017;" }, 4800);
  const kenwood = await probeCatPort("p", ts570.open, [4800], 5);
  assert.deepEqual(kenwood && [kenwood.family, kenwood.model], [
    "kenwood",
    "TS-570D",
  ]);
});

test("OM flags name the Elecraft model the way Hamlib's elecraft.c does", () => {
  assert.equal(elecraftFromOm(SIM.simelecraftk4["OM;"])?.model, "K4");
  // Index 13 is '0' on a KX2 or KX3, with the model digit after it.
  assert.equal(elecraftFromOm("OM AP--------01;")?.model, "KX2");
  assert.equal(elecraftFromOm("OM AP--------02;")?.model, "KX3");
  assert.equal(elecraftFromOm("OM AP----R-----;")?.model, "K3S");
  assert.equal(elecraftFromOm("OM AP---------;")?.model, "K3");
  assert.equal(elecraftFromOm("?;"), null);
});

test("probing only reads: ID;, then OM; and K2; for an Elecraft", async () => {
  const sims = Object.values(SIM);
  for (const replies of sims) {
    const { open, asked } = replayPort({ ...replies, "ID;": "ID017;" }, 9600);
    await probeCatPort("p", open, [38400, 9600], 5);
    for (const { command } of asked) {
      assert.ok(
        ["ID;", "OM;", "K2;"].includes(command),
        `probe sent ${command}`,
      );
    }
  }
});

test("a port where nothing answers is tried at every baud, then left alone", async () => {
  const { open, asked } = replayPort({}, 9600);
  assert.equal(await probeCatPort("p", open, [38400, 9600, 4800], 5), null);
  assert.deepEqual(
    asked.map((a) => a.baud),
    [38400, 9600, 4800],
  );
});

test("a port that cannot be opened is skipped", async () => {
  const open: CatLinkOpener = async () => null;
  assert.equal(await probeCatPort("p", open), null);
});

test("only USB-UART chips radios use are probed; other serial devices are never opened", async () => {
  const opened: string[] = [];
  const open: CatLinkOpener = async (port) => {
    opened.push(port);
    return null;
  };
  // Shapes as serialport's SerialPort.list() reports them on Linux.
  const list = async () => [
    { path: "/dev/ttyUSB0", vendorId: "0403", productId: "6001" }, // FTDI
    { path: "/dev/ttyUSB1", vendorId: "10c4", productId: "ea70" }, // CP2105
    { path: "/dev/ttyUSB2", vendorId: "067b", productId: "2303" }, // Prolific
    { path: "/dev/ttyUSB3", vendorId: "1a86", productId: "7523" }, // CH340
    { path: "/dev/ttyACM0", vendorId: "2341", productId: "0043" }, // Arduino Uno
    { path: "/dev/ttyACM1", vendorId: "1546", productId: "01a7" }, // u-blox GPS
    { path: "/dev/ttyS0" }, // on-board UART, no USB vendor
  ];

  await scanForCatRadios([], open, list);

  assert.deepEqual(
    [...new Set(opened)],
    ["/dev/ttyUSB0", "/dev/ttyUSB1", "/dev/ttyUSB2", "/dev/ttyUSB3"],
  );
});
