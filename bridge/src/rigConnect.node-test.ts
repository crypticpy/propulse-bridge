/**
 * rig.connect is sent again on every page reload, bridge reconnect, second
 * tab and settings save (#5167). Through the real `dist/server.js` against a
 * rigctld stand-in answering with replies recorded from Hamlib 4.6.5
 * `rigctld -m 1 -P RIG` (see rig.node-test.ts), a repeat for the same radio
 * keeps the running controller instead of building a second one, and a
 * changed one waits for the old controller to close the serial port. Before,
 * the new controller could not open the port and reported "no radio" for
 * about 5 s. The serial case runs against a radio on a pty
 * (fixtures/pty-radio.py) answering with frames recorded from an IC-7300MK2.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "server.js",
);

/** Hamlib 4.6.5 `rigctld -m 1 -P RIG`, recorded 2026-10-17. */
const RIGCTLD_DUMMY_CAT_PTT: Record<string, string> = {
  f: "145000000\n",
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
  "T 0": "RPRT 0\n",
};

async function startFakeRigctld() {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const cmd = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!socket.destroyed) {
          socket.write(RIGCTLD_DUMMY_CAT_PTT[cmd] ?? "RPRT -4\n");
        }
        nl = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

interface Envelope {
  type: string;
  id?: string;
  payload: Record<string, unknown>;
}

async function openClient(port: number) {
  for (let i = 0; i < 100; i++) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        // The bridge admits only ProPulse pages (#5647); this is the dev app.
        origin: "http://localhost:5173",
      });
      // Attach before `open` resolves: ws hands on a frame that arrived with
      // the upgrade response (the welcome, a broadcast) on nextTick, ahead of
      // the promise continuation, so a listener added after the await never
      // sees it (as in rotorDetect.node-test.ts, #5194).
      const messages: Envelope[] = [];
      ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      const request = (type: string, payload: unknown = {}) => {
        const id = `${type}-${Math.random().toString(36).slice(2)}`;
        ws.send(JSON.stringify({ type, id, payload, ts: new Date().toISOString() }));
        return new Promise<Envelope>((resolve, reject) => {
          const start = Date.now();
          const tick = () => {
            const found = messages.find((m) => m.id === id);
            if (found) return resolve(found);
            if (Date.now() - start > 10_000) {
              return reject(new Error(`no reply to ${type}`));
            }
            setTimeout(tick, 20);
          };
          tick();
        });
      };
      return { messages, request, close: () => ws.close() };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("bridge did not start");
}

async function startBridge(t: test.TestContext) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-connect-"));
  const port = await freePort();
  const bridge = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      BRIDGE_PORT: String(port),
      BRIDGE_STATIC_PORT: String(await freePort()),
      BRIDGE_DATA_DIR: dataDir,
      HAMLIB_BIN_DIR: dataDir,
      BRIDGE_ROTOR: "0",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const exited = new Promise((resolve) => bridge.once("exit", resolve));
  t.after(async () => {
    bridge.kill("SIGKILL");
    await exited;
    rmSync(dataDir, { recursive: true, force: true });
  });
  const client = await openClient(port);
  t.after(() => client.close());
  return { client };
}

test("a repeated rig.connect for the same radio keeps the running connection", async (t) => {
  const rigctld = await startFakeRigctld();
  t.after(() => rigctld.close());
  const { client } = await startBridge(t);
  const config = { backend: "hamlib", host: "127.0.0.1", port: rigctld.port };

  const first = await client.request("rig.connect", config);
  assert.equal(first.payload.connected, true);
  const connections = rigctld.connections();
  const seen = client.messages.length;

  const again = await client.request("rig.connect", config);
  assert.equal(again.payload.connected, true);
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(
    rigctld.connections(),
    connections,
    "the bridge dropped a working connection and opened a new one",
  );
  assert.ok(
    !client.messages
      .slice(seen)
      .some((m) => m.type === "rig.status" && m.payload.connected === false),
    "the radio was reported gone",
  );
});

interface PtyRadio {
  link: string;
}

/** A radio on a pty answering with frames recorded from an IC-7300MK2. */
async function startPtyRadio(t: test.TestContext): Promise<PtyRadio> {
  const fixtures = path.resolve(path.dirname(SERVER), "../src/fixtures");
  const dir = mkdtempSync(path.join(os.tmpdir(), "pty-radio-"));
  const link = path.join(dir, "ttyRADIO");
  const child = spawn("python3", [
    path.join(fixtures, "pty-radio.py"),
    link,
    path.join(fixtures, "ic7300mk2-civ-core-reads.json"),
    path.join(fixtures, "ic7300mk2-civ-rit-keyer.json"),
  ]);
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  const start = Date.now();
  while (!out.split("\n").includes("plugged")) {
    assert.ok(Date.now() - start < 5_000, "pty radio never started");
    await new Promise((r) => setTimeout(r, 10));
  }
  return { link };
}

test("a rig.connect that changes the Icom serial settings finds the radio at once", async (t) => {
  const radio = await startPtyRadio(t);
  const { client } = await startBridge(t);
  const config = {
    backend: "icom-serial",
    serialPort: radio.link,
    baudRate: 115200,
    radioAddress: 0xb6,
  };

  const first = await client.request("rig.connect", config);
  assert.equal(first.payload.backend, "icom-serial");
  const seen = client.messages.length;

  // Same radio again (a page reload), then a changed setting (a settings save).
  const again = await client.request("rig.connect", config);
  assert.equal(again.payload.backend, "icom-serial");
  const changed = await client.request("rig.connect", {
    ...config,
    baudRate: 57600,
  });
  assert.equal(
    changed.payload.backend,
    "icom-serial",
    "the new controller could not open the port the old one still held",
  );
  assert.ok(
    !client.messages
      .slice(seen)
      .some((m) => m.type === "rig.status" && m.payload.connected === false),
    "the radio was reported gone",
  );
});
