/**
 * The Icom serial backend notices a radio that has gone and comes back to it
 * (#5165), through the real RigController and serialport against a radio on
 * a pty (fixtures/pty-radio.py) that answers with frames recorded from an
 * IC-7300MK2.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RigController } from "./rig.js";
import type { RigStatus } from "./types.js";

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/fixtures",
);

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface PtyRadio {
  link: string;
  send(cmd: "unplug" | "plug" | "silent" | "answer" | "log"): Promise<void>;
  /** Frames the radio received since "log", as hex. */
  heard(): string[];
}

async function startPtyRadio(
  t: test.TestContext,
  recordings: string[] = [],
): Promise<PtyRadio> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pty-radio-"));
  const link = path.join(dir, "ttyRADIO");
  const child: ChildProcessWithoutNullStreams = spawn("python3", [
    path.join(FIXTURES, "pty-radio.py"),
    link,
    path.join(FIXTURES, "ic7300mk2-civ-core-reads.json"),
    path.join(FIXTURES, "ic7300mk2-civ-rit-keyer.json"),
    ...recordings.map((name) => path.join(FIXTURES, name)),
  ]);
  let out = "";
  const heard: string[] = [];
  let partial = "";
  child.stdout.on("data", (d: Buffer) => {
    out += d.toString();
    const lines = (partial + d.toString()).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith("rx ")) heard.push(line.slice(3));
  });
  const said = async (word: string) => {
    const start = Date.now();
    while (!out.split("\n").includes(word)) {
      assert.ok(Date.now() - start < 5_000, `pty radio never said ${word}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    out = "";
  };
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  await said("plugged");
  return {
    link,
    send: async (cmd) => {
      child.stdin.write(`${cmd}\n`);
      await said(cmd === "unplug" ? "unplugged" : cmd === "plug" ? "plugged" : cmd);
    },
    heard: () => [...heard],
  };
}

async function icomController(t: test.TestContext, link: string) {
  const controller = new RigController({
    hamlibPort: await closedPort(),
    flrigPort: await closedPort(),
    icomSerial: { port: link, baudRate: 115200, radioAddress: 0xb6 },
  });
  const statuses: RigStatus[] = [];
  controller.onStatus((s) => statuses.push(s));
  controller.onError(() => undefined);
  t.after(() => controller.stop());
  return { controller, statuses };
}

async function until(
  statuses: RigStatus[],
  from: number,
  pred: (s: RigStatus) => boolean,
  ms: number,
  what: string,
): Promise<number> {
  const start = Date.now();
  for (;;) {
    const i = statuses.findIndex((s, k) => k >= from && pred(s));
    if (i >= 0) return i;
    assert.ok(Date.now() - start < ms, `${what} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("a radio unplugged and plugged back in is seen gone, then reconnected", async (t) => {
  const radio = await startPtyRadio(t);
  const { controller, statuses } = await icomController(t, radio.link);

  assert.equal(await controller.start(), "icom-serial");
  const up = await until(statuses, 0, (s) => s.connected && s.frequency === 7_188_000, 3_000, "first status");

  await radio.send("unplug");
  const gone = await until(statuses, up + 1, (s) => !s.connected, 3_000, "disconnected");
  await radio.send("plug");
  await until(statuses, gone + 1, (s) => s.connected && s.frequency === 7_188_000, 10_000, "reconnected");
});

test("a radio switched off with the port still there is seen gone, then reconnected", async (t) => {
  const radio = await startPtyRadio(t);
  const { controller, statuses } = await icomController(t, radio.link);

  assert.equal(await controller.start(), "icom-serial");
  const up = await until(statuses, 0, (s) => s.connected, 3_000, "first status");

  await radio.send("silent");
  const gone = await until(statuses, up + 1, (s) => !s.connected, 6_000, "disconnected");
  await radio.send("answer");
  await until(statuses, gone + 1, (s) => s.connected, 10_000, "reconnected");
});

test("disconnecting while the scope streams puts the radio's scope back first (#5372)", async (t) => {
  // The MK2 as found (scope display on, CI-V data output off) answers the
  // scope commands as recorded (ic7300mk2-civ-scope.json, #5281).
  const radio = await startPtyRadio(t, ["ic7300mk2-civ-scope.json"]);
  const { controller, statuses } = await icomController(t, radio.link);
  assert.equal(await controller.start(), "icom-serial");
  await until(statuses, 0, (s) => s.connected, 3_000, "first status");

  await radio.send("log");
  await controller.startSpectrum();
  // Disconnect with the stream still running, as /sdr's Disconnect does.
  await controller.stop();

  const heard = radio.heard();
  const on = heard.indexOf("fe fe b6 e0 27 11 01 fd");
  assert.ok(on >= 0, "the scope's data output was turned on");
  assert.ok(
    heard.indexOf("fe fe b6 e0 27 11 00 fd", on) > on,
    "data output was turned off again before the port closed",
  );
  // The display was on when found, so it is left on.
  assert.equal(heard.includes("fe fe b6 e0 27 10 00 fd"), false);
});
