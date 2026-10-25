/**
 * End to end through the real bridge server: the `hamlib.*` messages start a
 * managed rigctld, the rig controller connects to it, and a restarted bridge
 * brings the same radio back from the stored config.
 *
 * Hamlib itself is replaced by shims in a temporary HAMLIB_BIN_DIR: `rigctld`
 * runs fixtures/fake-rigctld.mjs (behaviour recorded from Hamlib 4.6.5) and
 * `rigctl -l` prints the recorded 4.6.5 model list; `rotctld` and `rotctl -l`
 * do the same for the rotator (#5063).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, "../../src/hamlib/fixtures");
const SERVER = path.resolve(HERE, "../server.js");

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function writeShims(binDir: string): void {
  const sh = (body: string) => `#!/bin/sh\n${body}\n`;
  writeFileSync(
    path.join(binDir, "rigctld"),
    sh(
      `exec "${process.execPath}" "${path.join(FIXTURES, "fake-rigctld.mjs")}" "$@"`,
    ),
  );
  writeFileSync(
    path.join(binDir, "rigctl"),
    sh(
      `[ "$1" = "-l" ] && exec cat "${path.join(FIXTURES, "rigctl-l-4.6.5.txt")}"\nexit 1`,
    ),
  );
  writeFileSync(
    path.join(binDir, "rotctld"),
    sh(
      `exec "${process.execPath}" "${path.join(FIXTURES, "fake-rotctld.mjs")}" "$@"`,
    ),
  );
  writeFileSync(
    path.join(binDir, "rotctl"),
    sh(
      `[ "$1" = "-l" ] && exec cat "${path.join(FIXTURES, "rotctl-l-4.6.5.txt")}"\nexit 1`,
    ),
  );
  for (const tool of ["rigctld", "rigctl", "rotctld", "rotctl"]) {
    chmodSync(path.join(binDir, tool), 0o755);
  }
}

interface Envelope {
  type: string;
  id?: string;
  payload: Record<string, unknown>;
}

class Client {
  readonly messages: Envelope[] = [];
  private constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => this.messages.push(JSON.parse(data.toString())));
  }

  static async open(port: number): Promise<Client> {
    for (let i = 0; i < 100; i++) {
      try {
        const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
          // The bridge admits only ProPulse pages (#5647); this is the dev app.
          origin: "http://localhost:5173",
        });
        // Attach before `open` resolves: ws hands on a frame that arrived
        // with the upgrade response (the welcome, a broadcast) on nextTick,
        // ahead of the promise continuation, so a listener added after the
        // await never sees it (as in rotorDetect.node-test.ts, #5194).
        const client = new Client(ws);
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        return client;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    throw new Error("bridge did not start");
  }

  async request(type: string, payload: unknown = {}): Promise<Envelope> {
    const id = `${type}-${Math.random().toString(36).slice(2)}`;
    this.ws.send(
      JSON.stringify({
        type,
        id,
        payload,
        ts: new Date().toISOString(),
        timestamp: Date.now(),
      }),
    );
    return this.waitFor((m) => m.id === id);
  }

  waitFor(pred: (m: Envelope) => boolean, ms = 10_000): Promise<Envelope> {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const tick = () => {
        const found = this.messages.find(pred);
        if (found) return resolve(found);
        if (Date.now() - start > ms) {
          return reject(
            new Error(
              `timed out; saw ${this.messages.map((m) => m.type).join(", ")}`,
            ),
          );
        }
        setTimeout(tick, 25);
      };
      tick();
    });
  }

  /**
   * Ask until the answer matches. State the bridge reached before this
   * client connected is never broadcast to it, so a restarted bridge is
   * checked by asking, not by waiting for a broadcast it may already have
   * sent.
   */
  async poll(
    type: string,
    pred: (m: Envelope) => boolean,
    ms = 10_000,
  ): Promise<Envelope> {
    const deadline = Date.now() + ms;
    for (;;) {
      const reply = await this.request(type);
      if (pred(reply)) return reply;
      if (Date.now() > deadline) {
        throw new Error(
          `timed out asking ${type}; last ${JSON.stringify(reply.payload)}`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  close(): void {
    this.ws.close();
  }
}

async function startBridge(env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
  return child;
}

function stopBridge(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether the process is still alive after up to `ms` for it to exit. */
async function aliveAfter(pid: number, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (isAlive(pid)) {
    if (Date.now() > deadline) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const isRigUp = (m: Envelope) =>
  m.type === "rig.status" &&
  m.payload.connected === true &&
  m.payload.frequency === 145_000_000;

test("hamlib.* messages run a managed rigctld the rig controller connects to", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bridge-hamlib-"));
  const binDir = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  mkdirSync(binDir);
  writeShims(binDir);

  const env = {
    HAMLIB_BIN_DIR: binDir,
    BRIDGE_DATA_DIR: dataDir,
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
  };
  let bridge = await startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    rmSync(root, { recursive: true, force: true });
  });

  let client = await Client.open(Number(env.BRIDGE_PORT));
  const welcome = await client.waitFor((m) => m.type === "bridge.welcome");
  assert.ok((welcome.payload.capabilities as string[]).includes("hamlib"));

  const status = await client.request("hamlib.status");
  assert.equal(status.type, "hamlib.status.ack");
  assert.equal(status.payload.installed, true);
  assert.deepEqual(status.payload.managed, { state: "stopped", restarts: 0 });

  const models = await client.request("hamlib.models");
  const list = models.payload.models as Array<{ id: number; model: string }>;
  assert.equal(list.length, 314);
  assert.equal(list.find((m) => m.id === 3073)?.model, "IC-7300");

  const ports = await client.request("hamlib.ports");
  assert.equal(ports.type, "hamlib.ports.ack");
  assert.ok(
    Array.isArray(ports.payload.ports),
    "every serial port, possibly none",
  );

  // The app's managed mode before rigctld runs: acknowledged, not connected.
  const early = await client.request("rig.connect", {
    backend: "hamlib",
    managed: true,
  });
  assert.equal(early.type, "rig.connect.ack");
  assert.deepEqual(early.payload, {
    connected: false,
    backend: "hamlib",
    managed: true,
  });

  const bad = await client.request("hamlib.start", { model: "x" });
  assert.equal(bad.type, "error");
  assert.equal(bad.payload.code, "HAMLIB_INVALID_CONFIG");

  const started = await client.request("hamlib.start", {
    model: 1,
    pttType: "RIG",
  });
  assert.equal(started.type, "hamlib.start.ack");
  const running = await client.waitFor(
    (m) => m.type === "hamlib.state" && m.payload.state === "running",
  );
  const firstPid = running.payload.pid as number;
  await client.waitFor(isRigUp);

  // Once it runs, the app's managed connect lands on the bridge's rigctld,
  // not on a host and port the app holds.
  const managedConnect = await client.request("rig.connect", {
    backend: "hamlib",
    managed: true,
  });
  assert.deepEqual(managedConnect.payload, {
    connected: true,
    backend: "hamlib",
    managed: true,
  });
  assert.ok(
    existsSync(path.join(dataDir, "managed-rig.json")),
    "the choice is stored",
  );

  // A restarted bridge brings the same radio back with no client asking.
  client.close();
  await stopBridge(bridge);
  assert.equal(
    await aliveAfter(firstPid),
    false,
    "bridge shutdown stops its rigctld",
  );
  bridge = await startBridge(env);
  client = await Client.open(Number(env.BRIDGE_PORT));
  const restored = await client.poll(
    "hamlib.status",
    (m) => (m.payload.managed as { state: string }).state === "running",
  );
  await client.poll("rig.status", isRigUp);

  // A bridge killed outright leaves its rigctld holding the radio's port; the
  // next bridge ends it before launching its own.
  const orphanPid = (restored.payload.managed as { pid: number }).pid;
  client.close();
  await new Promise<void>((resolve) => {
    bridge.once("exit", () => resolve());
    bridge.kill("SIGKILL");
  });
  assert.equal(isAlive(orphanPid), true, "SIGKILL leaves rigctld behind");
  bridge = await startBridge(env);
  client = await Client.open(Number(env.BRIDGE_PORT));
  await client.poll("rig.status", isRigUp);
  assert.equal(
    await aliveAfter(orphanPid),
    false,
    "the orphaned rigctld was ended",
  );

  // A Stop sent right behind a Start is not undone by it (#5039 review):
  // nothing runs and nothing is stored once both have answered.
  const racedStart = client.request("hamlib.start", {
    model: 1,
    pttType: "RIG",
  });
  const racedStop = client.request("hamlib.stop");
  await Promise.all([racedStart, racedStop]);
  await new Promise((r) => setTimeout(r, 500));
  const settled = await client.request("hamlib.status");
  assert.equal((settled.payload.managed as { state: string }).state, "stopped");
  assert.equal(
    existsSync(path.join(dataDir, "managed-rig.json")),
    false,
    "the raced start stored nothing",
  );
  await client.request("hamlib.start", { model: 1, pttType: "RIG" });
  await client.waitFor(
    (m) => m.type === "hamlib.state" && m.payload.state === "running",
  );

  const stopped = await client.request("hamlib.stop");
  assert.equal(stopped.type, "hamlib.stop.ack");
  assert.equal((stopped.payload.managed as { state: string }).state, "stopped");
  await client.waitFor(
    (m) => m.type === "rig.status" && m.payload.connected === false,
  );
  assert.equal(
    existsSync(path.join(dataDir, "managed-rig.json")),
    false,
    "the choice is forgotten",
  );
  client.close();
});

test("hamlib.rotator.* run a managed rotctld the rotor client follows (#5063)", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bridge-rotctld-"));
  const binDir = path.join(root, "bin");
  const dataDir = path.join(root, "data");
  mkdirSync(binDir);
  writeShims(binDir);

  // The operator's own endpoint, where nothing listens: the managed rotctld
  // replaces it while it runs and hands it back when stopped.
  const ownPort = await freePort();
  const env = {
    HAMLIB_BIN_DIR: binDir,
    BRIDGE_DATA_DIR: dataDir,
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
    ROTCTLD_PORT: String(ownPort),
  };
  let bridge = await startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    rmSync(root, { recursive: true, force: true });
  });

  let client = await Client.open(Number(env.BRIDGE_PORT));
  const welcome = await client.waitFor((m) => m.type === "bridge.welcome");
  assert.ok(
    (welcome.payload.capabilities as string[]).includes("hamlib-rotator"),
  );

  const status = await client.request("hamlib.rotator.status");
  assert.equal(status.type, "hamlib.rotator.status.ack");
  assert.equal(status.payload.installed, true);
  assert.deepEqual(status.payload.managed, { state: "stopped", restarts: 0 });

  const models = await client.request("hamlib.rotator.models");
  const list = models.payload.models as Array<{ id: number; model: string }>;
  assert.equal(list.length, 57);
  assert.equal(list.find((m) => m.id === 603)?.model, "GS-232B");

  const bad = await client.request("hamlib.rotator.start", { model: "x" });
  assert.equal(bad.type, "error");
  assert.equal(bad.payload.code, "HAMLIB_INVALID_CONFIG");

  const started = await client.request("hamlib.rotator.start", { model: 1 });
  assert.equal(started.type, "hamlib.rotator.start.ack");
  const running = await client.waitFor(
    (m) => m.type === "hamlib.rotator.state" && m.payload.state === "running",
  );
  const managedPort = running.payload.port as number;
  const firstPid = running.payload.pid as number;

  // The rotor client moves to it, identified as the dummy rotator.
  const isManagedRotor = (m: Envelope) =>
    m.payload.connected === true &&
    m.payload.endpoint === `127.0.0.1:${managedPort}` &&
    m.payload.model === "Hamlib Dummy";
  await client.poll("rotor.status", isManagedRotor);
  assert.ok(
    existsSync(path.join(dataDir, "managed-rotator.json")),
    "the choice is stored",
  );

  // A restarted bridge brings the rotator back with no client asking.
  client.close();
  await stopBridge(bridge);
  assert.equal(
    await aliveAfter(firstPid),
    false,
    "bridge shutdown stops its rotctld",
  );
  bridge = await startBridge(env);
  client = await Client.open(Number(env.BRIDGE_PORT));
  const restored = await client.poll(
    "hamlib.rotator.status",
    (m) => (m.payload.managed as { state: string }).state === "running",
  );
  const restoredPort = (restored.payload.managed as { port: number }).port;
  await client.poll(
    "rotor.status",
    (m) =>
      m.payload.connected === true &&
      m.payload.endpoint === `127.0.0.1:${restoredPort}`,
  );

  // Stopping it hands the rotor back to the operator's endpoint.
  const stopped = await client.request("hamlib.rotator.stop");
  assert.equal(stopped.type, "hamlib.rotator.stop.ack");
  assert.equal((stopped.payload.managed as { state: string }).state, "stopped");
  await client.poll(
    "rotor.status",
    (m) =>
      m.payload.connected === false &&
      m.payload.endpoint === `127.0.0.1:${ownPort}`,
  );
  assert.equal(
    existsSync(path.join(dataDir, "managed-rotator.json")),
    false,
    "the choice is forgotten",
  );
  client.close();
});

test("BRIDGE_ROTOR=0 refuses to start a managed rotctld", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "bridge-rotctld-off-"));
  const binDir = path.join(root, "bin");
  mkdirSync(binDir);
  writeShims(binDir);
  const env = {
    HAMLIB_BIN_DIR: binDir,
    BRIDGE_DATA_DIR: path.join(root, "data"),
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
    BRIDGE_ROTOR: "0",
  };
  const bridge = await startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    rmSync(root, { recursive: true, force: true });
  });
  const client = await Client.open(Number(env.BRIDGE_PORT));
  const welcome = await client.waitFor((m) => m.type === "bridge.welcome");
  assert.ok(
    !(welcome.payload.capabilities as string[]).includes("hamlib-rotator"),
  );
  const refused = await client.request("hamlib.rotator.start", { model: 1 });
  assert.equal(refused.type, "error");
  assert.equal(refused.payload.code, "ROTOR_UNAVAILABLE");
  client.close();
});
