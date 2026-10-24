#!/usr/bin/env node
/**
 * Stand-in for Hamlib 4.6.5 rotctld in the managed-rotctld tests (#5063).
 * Every behaviour below was recorded from the real binary on agent-vm,
 * 2026-10-24:
 *
 * - `-m 99999` (no such model): prints the two lines below and exits 2.
 * - `-r /dev/ttyUSB9` that does not exist (`-m 601`, GS-232A): prints the
 *   serial_open failure and exits 2 — unlike rigctld, which keeps listening.
 * - otherwise the dummy rotator (`-m 1`): `p` answers azimuth and elevation
 *   on two lines ("0.00"), `P <az> <el>` and `S` answer "RPRT 0",
 *   `\dump_caps` answers the caps below.
 *
 * Test-only knob (environment): FAKE_ROTCTLD_LOG appends one line per launch
 * with the argument list. FAKE_ROTCTLD_MISSING_UNTIL names a file: while it
 * exists, the serial port counts as missing (the controller is unplugged).
 */
import { appendFileSync, existsSync } from "node:fs";
import { createServer } from "node:net";

const args = process.argv.slice(2);
const arg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

if (process.env.FAKE_ROTCTLD_LOG) {
  appendFileSync(process.env.FAKE_ROTCTLD_LOG, `${JSON.stringify(args)}\n`);
}

const model = Number(arg("-m") ?? 1);
if (model === 99999) {
  process.stderr.write(
    "Unknown rot num 99999, or initialization error.\nPlease check with --list option.\n",
  );
  process.exit(2);
}

const device = arg("-r");
const unplugged = process.env.FAKE_ROTCTLD_MISSING_UNTIL;
if (
  (device && device.startsWith("/dev/ttyUSB9")) ||
  (unplugged && existsSync(unplugged))
) {
  process.stderr.write(
    `rot_open called\nserial_open: ${device}\nserial_open(335): open failed#1 No such file or directory\n` +
      `serial_open: Unable to open ${device} - No such file or directory\nIO error\n \n`,
  );
  process.exit(2);
}

const DUMP_CAPS = [
  "Caps dump for model:\t1",
  "Model name:\t\tDummy",
  "Mfg name:\t\tHamlib",
  "Backend version:\t20220531.0",
  "Backend copyright:\tLGPL",
  "Backend status:\t\tStable",
  "Rot type:\t\tAz-El",
  "Port type:\t\tNone",
].join("\n");

let az = 0;
let el = 0;
const server = createServer((socket) => {
  let buffer = "";
  socket.setEncoding("utf-8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      const [cmd, ...rest] = line.split(/\s+/);
      if (cmd === "p") socket.write(`${az.toFixed(2)}\n${el.toFixed(2)}\n`);
      else if (cmd === "P") {
        az = Number(rest[0]);
        el = Number(rest[1]);
        socket.write("RPRT 0\n");
      } else if (cmd === "S") socket.write("RPRT 0\n");
      else if (cmd === "\\dump_caps") socket.write(`${DUMP_CAPS}\n`);
    }
  });
  socket.on("error", () => undefined);
});
server.listen(Number(arg("-t") ?? 4533), arg("-T") ?? "127.0.0.1");
process.on("SIGTERM", () => process.exit(143));
