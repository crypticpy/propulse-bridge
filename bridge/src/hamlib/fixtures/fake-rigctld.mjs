#!/usr/bin/env node
/**
 * Stand-in for Hamlib 4.6.5 rigctld in the managed-rigctld tests. Every
 * behaviour below was recorded from the real binary on agent-vm, 2026-10-17:
 *
 * - `-m 99999` (no such model): prints the two lines below and exits 2.
 * - `-r /dev/ttyUSB9` that does not exist: prints the serial_open failure,
 *   keeps listening on its TCP port, and never answers a command.
 * - otherwise: the dummy rig (`-m 1 -P RIG`) replies in DUMMY_REPLIES, one
 *   command per line; sets (upper-case commands) answer "RPRT 0", unknown
 *   reads "RPRT -4".
 * - `--version`: prints the line below and exits 0.
 * - SIGTERM: prints "Terminating application, caught signal 15" and exits.
 *
 * Test-only knobs (environment): FAKE_RIGCTLD_EXIT_AFTER_MS exits with code 1
 * after that long (a crash); FAKE_RIGCTLD_SILENT_AFTER_MS stops answering after
 * that long (the radio switched off). FAKE_RIGCTLD_LOG appends one line per
 * launch with the argument list.
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";

const args = process.argv.slice(2);
const arg = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args.includes("--version")) {
  process.stdout.write(
    "rigctld Hamlib 4.6.5 2025-09-05T19:49:48Z SHA=8a6bd5 64-bit\n",
  );
  process.exit(0);
}

if (process.env.FAKE_RIGCTLD_LOG) {
  appendFileSync(process.env.FAKE_RIGCTLD_LOG, `${JSON.stringify(args)}\n`);
}

const model = Number(arg("-m") ?? "1");
const port = Number(arg("-t") ?? "4532");
const host = arg("-T") ?? "0.0.0.0";
const device = arg("-r");

if (model === 99999) {
  process.stderr.write(
    "Unknown rig num 99999, or initialization error.\nPlease check with --list option.\n",
  );
  process.exit(2);
}

let answering = true;
if (device && device.startsWith("/dev/ttyUSB9")) {
  answering = false;
  process.stderr.write(
    [
      `serial_open: ${device}`,
      "serial_open(335): open failed#1 No such file or directory",
      `serial_open: Unable to open ${device} - No such file or directory`,
      `port_open: serial_open(${device}) status=-6, err=No such file or directory`,
      "rig.c(1204):rig_open returning2(-6) IO error",
      "",
      "IO error",
      ` ${device} No such file or directory `,
      "",
    ].join("\n"),
  );
}

const silentAfter = Number(process.env.FAKE_RIGCTLD_SILENT_AFTER_MS ?? "0");
if (silentAfter > 0) setTimeout(() => (answering = false), silentAfter);

const exitAfter = Number(process.env.FAKE_RIGCTLD_EXIT_AFTER_MS ?? "0");
if (exitAfter > 0) {
  setTimeout(() => {
    process.stderr.write("rig_open: error = IO error\n");
    process.exit(1);
  }, exitAfter);
}

// Recorded from `rigctld -m 1 -P RIG` (Hamlib 4.6.5), every read the
// bridge's rig poll sends.
const DUMMY_REPLIES = {
  m: "FM\n15000\n",
  t: "0\n",
  "l STRENGTH": "-33\n",
  v: "VFOA\n",
  "u RIT": "0\n",
  "l RIT": "RPRT -1\n",
  "u XIT": "0\n",
  "l XIT": "RPRT -1\n",
  s: "0\nNone\n",
  "u ANF": "0\n",
  "u FBKIN": "0\n",
  "u VOX": "0\n",
  "l KEYSPD": "0\n",
  "l IF": "0\n",
  "l AGC": "0\n",
  "l RFPOWER_METER_WATTS": "0\n",
  "l SWR": "0\n",
  "l ALC": "0\n",
};

let frequency = "145000000";
const server = createServer((socket) => {
  let buffer = "";
  socket.setEncoding("utf-8");
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const cmd = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (answering) {
        if (cmd === "f") socket.write(`${frequency}\n`);
        else if (cmd.startsWith("F ")) {
          frequency = cmd.slice(2);
          socket.write("RPRT 0\n");
        } else if (cmd in DUMMY_REPLIES) socket.write(DUMMY_REPLIES[cmd]);
        else if (/^[A-Z]/.test(cmd)) socket.write("RPRT 0\n");
        else socket.write("RPRT -4\n");
      }
      nl = buffer.indexOf("\n");
    }
  });
});
server.listen(port, host);

process.on("SIGTERM", () => {
  process.stderr.write("\nTerminating application, caught signal 15\n");
  process.exit(0);
});
