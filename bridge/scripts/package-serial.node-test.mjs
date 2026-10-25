/**
 * The packaged bridge (#5059) talks to a radio over serial: the runtime built
 * into the executable really reads a serial port's data (#5531).
 *
 *   npm run test:package-serial    (after `npm run package`)
 *
 * The radio is fixtures/pty-radio.py, a pty answering with frames recorded
 * from an IC-7300MK2; only that pty is opened, never a real serial port. It
 * needs Python 3 and a pty, so it runs on Linux and macOS; Windows has no
 * pty, and the Release workflow runs this file on the other platforms only.
 * scripts/package.node-test.mjs covers the rest of the package everywhere.
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const bridgeDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const OS_NAMES = { linux: "linux", darwin: "macos" };
const packageDir = path.join(
  bridgeDir,
  "package-out",
  `propulse-bridge-${OS_NAMES[process.platform]}-${process.arch}`,
);
const fixtures = path.join(bridgeDir, "src", "fixtures");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "propulse-bridge-serial-"));
/** Each child with a promise that settles once it has exited. */
const children = new Map();

function track(child) {
  const exited = new Promise((resolve) => child.once("exit", resolve));
  children.set(child, exited);
  return exited;
}

after(async () => {
  const running = [...children];
  for (const [child] of running) child.kill("SIGTERM");
  await Promise.all(running.map(([, exited]) => exited));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function until(check, ms, what) {
  const start = Date.now();
  while (!check()) {
    assert.ok(Date.now() - start < ms, `${what} within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("the package reads an Icom radio's answers over serial as they come", async () => {
  assert.ok(
    fs.existsSync(path.join(packageDir, "propulse-bridge")),
    `no package at ${packageDir}; run \`npm run package\` in bridge/`,
  );
  const appDir = path.join(root, "app");
  fs.cpSync(packageDir, appDir, { recursive: true });
  fs.mkdirSync(path.join(root, "data"));

  const link = path.join(root, "ttyRADIO");
  const radio = spawn("python3", [
    path.join(fixtures, "pty-radio.py"),
    link,
    path.join(fixtures, "ic7300mk2-civ-core-reads.json"),
    path.join(fixtures, "ic7300mk2-civ-rit-keyer.json"),
  ]);
  track(radio);
  let said = "";
  radio.stdout.on("data", (d) => (said += d));
  await until(() => said.split("\n").includes("plugged"), 5_000, "pty radio");

  const port = await freePort();
  const bridge = spawn(path.join(appDir, "propulse-bridge"), [], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: root,
      BRIDGE_DATA_DIR: path.join(root, "data"),
      BRIDGE_PORT: String(port),
      BRIDGE_STATIC_PORT: String(await freePort()),
      BRIDGE_ROTOR: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  track(bridge);
  let output = "";
  bridge.stdout.on("data", (d) => (output += d));
  bridge.stderr.on("data", (d) => (output += d));

  const messages = [];
  let ws;
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        // The bridge admits only ProPulse pages (#5647); this is the dev app.
        origin: "http://localhost:5173",
      });
      ws.on("message", (raw) => messages.push(JSON.parse(String(raw))));
      await new Promise((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      break;
    } catch {
      assert.equal(bridge.exitCode, null, `bridge exited:\n${output}`);
      assert.ok(Date.now() < deadline, `bridge did not listen:\n${output}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  try {
    const id = "rig-connect-1";
    const sent = Date.now();
    ws.send(
      JSON.stringify({
        type: "rig.connect",
        id,
        payload: {
          backend: "icom-serial",
          serialPort: link,
          baudRate: 115200,
          radioAddress: 0xb6,
        },
        ts: new Date().toISOString(),
      }),
    );
    await until(
      () => messages.some((m) => m.id === id),
      10_000,
      "rig.connect reply",
    );
    const reply = messages.find((m) => m.id === id);
    assert.equal(reply.payload?.backend, "icom-serial", JSON.stringify(reply));

    // 7.188 MHz is the frequency in the recorded frames.
    const isFrequency = (m) =>
      m.type === "rig.status" &&
      m.payload?.connected === true &&
      m.payload?.frequency === 7_188_000;
    await until(() => messages.some(isFrequency), 10_000, "radio's frequency");
    // The pty answers within milliseconds. Answers read only when some other
    // event wakes the event loop (serialport on Node 26.4+, #5531) arrive
    // seconds late instead.
    const elapsed = Date.now() - sent;
    assert.ok(
      elapsed < 1_500,
      `the radio's frequency took ${elapsed} ms; its answers were not read as they came\n${output}`,
    );
  } finally {
    ws.close();
  }
});
