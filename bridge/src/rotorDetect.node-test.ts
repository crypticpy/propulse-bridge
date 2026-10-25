/**
 * NOTE (suite parallelism): this file spawns full bridge servers and fake
 * daemons and asserts on wall-clock waits. It flakes when suite files run
 * in parallel (starved timers hide behind timeouts; tip 3f12b30, #5147),
 * so bridge/package.json `test` pins `node --test --test-concurrency=1`
 * (the whole suite still takes seconds). Do not drop that flag without
 * re-proving this file under parallel load.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import {
  identifyRotctld,
  loadRotorEndpoint,
  parseRotatorCaps,
  parseRotorEndpoint,
  saveRotorEndpoint,
} from "./rotorDetect.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, "../src/fixtures");
/** `\dump_caps` replies recorded from Hamlib 4.6.5 `rotctld -m 1` and `rigctld -m 1`. */
const recorded = (name: string): string =>
  (
    JSON.parse(readFileSync(path.join(FIXTURES, name), "utf-8")) as {
      reply: string;
    }
  ).reply;
const ROTCTLD_CAPS = recorded("rotctld-m1-dump_caps.json");
const RIGCTLD_CAPS = recorded("rigctld-m1-dump_caps.json");

interface FakeDaemon {
  port: number;
  received: string[];
  close(): Promise<void>;
}

/**
 * A daemon that answers each command line from a table, as the real ones do
 * (rotctld `p` → "0.00\n0.00\n" and `P` → "RPRT 0", recorded alongside the
 * caps). A command missing from the table gets no answer: rigctld waits for
 * get_parm's argument after a bare `p`.
 */
async function startFakeDaemon(
  replies: Record<string, string>,
): Promise<FakeDaemon> {
  const received: string[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const cmd = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        received.push(cmd);
        const key = cmd.startsWith("P ") ? "P" : cmd;
        if (key in replies && !socket.destroyed) socket.write(replies[key]);
        nl = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

const ROTATOR = {
  "\\dump_caps": ROTCTLD_CAPS,
  p: "0.00\n0.00\n",
  P: "RPRT 0\n",
  S: "RPRT 0\n",
};
const RIG_DAEMON = { "\\dump_caps": RIGCTLD_CAPS };

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

test("a rotctld's caps name its rotator; a rig daemon's do not", () => {
  assert.deepEqual(parseRotatorCaps(ROTCTLD_CAPS), {
    model: "Hamlib Dummy",
    rotType: "Az-El",
  });
  assert.equal(parseRotatorCaps(RIGCTLD_CAPS), null);
  assert.equal(parseRotatorCaps(""), null);
});

test("identifies a rotctld, and nothing else, over TCP", async (t) => {
  const rotator = await startFakeDaemon(ROTATOR);
  const rig = await startFakeDaemon(RIG_DAEMON);
  const silent = await startFakeDaemon({});
  t.after(async () => {
    await rotator.close();
    await rig.close();
    await silent.close();
  });
  assert.deepEqual(await identifyRotctld("127.0.0.1", rotator.port), {
    model: "Hamlib Dummy",
    rotType: "Az-El",
  });
  assert.equal(await identifyRotctld("127.0.0.1", rig.port), null);
  assert.equal(await identifyRotctld("127.0.0.1", silent.port, 300), null);
  // Nothing listening.
  const closed = await startFakeDaemon({});
  const closedPort = closed.port;
  await closed.close();
  assert.equal(await identifyRotctld("127.0.0.1", closedPort, 300), null);
  // Only the identity question was asked.
  assert.deepEqual(rig.received, ["\\dump_caps"]);
});

test("an unusable probe endpoint resolves null instead of rejecting", async () => {
  // A synchronously-throwing socket setup (bad port here; resource
  // exhaustion under load in production) must not reject: the rotor
  // handlers are fired as floating promises, so a rejection kills the
  // whole bridge child and every later client wait times out (tip e298456,
  // #5181). No rotator is the answer, never a crash.
  assert.equal(await identifyRotctld("127.0.0.1", 70000), null);
});

// ---------------------------------------------------------------------------
// The runtime endpoint
// ---------------------------------------------------------------------------

test("validates a rotor endpoint", () => {
  assert.deepEqual(
    parseRotorEndpoint({ host: " 192.168.1.20 ", port: "4535" }),
    {
      host: "192.168.1.20",
      port: 4535,
    },
  );
  for (const bad of [
    null,
    {},
    { host: "", port: 4533 },
    { host: "a b", port: 4533 },
    { host: "x", port: 0 },
    { host: "x", port: 70000 },
    { host: "h/x", port: 4533 },
  ]) {
    assert.equal(parseRotorEndpoint(bad), null, JSON.stringify(bad));
  }
});

test("timeout reports describe payload-less broadcasts without throwing", () => {
  // Flat daemon-protocol broadcasts carry no `payload` key; the old inline
  // `JSON.stringify(m.payload).slice(0, 80)` threw on these and hid the
  // timed-out wait (tip 3f12b30, #5147).
  assert.equal(
    describeEnvelope({ type: "radio:state" } as Envelope),
    "radio:statenull",
  );
  assert.equal(
    describeEnvelope({ type: "rotor.status", payload: { connected: true } }),
    'rotor.status{"connected":true}',
  );
  const long = describeEnvelope({
    type: "bridge.welcome",
    payload: { capabilities: Array.from({ length: 30 }, (_, i) => `cap-${i}`) },
  });
  assert.ok(long.startsWith("bridge.welcome{"));
  assert.ok(long.length <= "bridge.welcome".length + 80);
});

test("a stored endpoint wins over the environment and survives a restart", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rotor-endpoint-"));
  const file = path.join(dir, "nested", "rotor.json");
  try {
    const env = { ROTCTLD_HOST: "10.0.0.5", ROTCTLD_PORT: "4540" };
    assert.deepEqual(await loadRotorEndpoint(env, file), {
      host: "10.0.0.5",
      port: 4540,
    });
    await saveRotorEndpoint({ host: "127.0.0.1", port: 4535 }, file);
    assert.deepEqual(await loadRotorEndpoint(env, file), {
      host: "127.0.0.1",
      port: 4535,
    });
    writeFileSync(file, "{ truncated");
    assert.deepEqual(await loadRotorEndpoint(env, file), {
      host: "10.0.0.5",
      port: 4540,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Through the real bridge
// ---------------------------------------------------------------------------

const SERVER = path.resolve(HERE, "server.js");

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

/**
 * One line per received envelope for timeout reports. Never throws: the
 * server also sends flat daemon-protocol broadcasts (`radio:state`,
 * `radio:smeter`, …) that carry no `payload` key, and `JSON.stringify`
 * of a missing payload is `undefined`, whose `.slice` crashed the old
 * timeout builder and hid which wait had timed out (tip 3f12b30, #5147).
 */
function describeEnvelope(m: Envelope): string {
  return `${m.type}${JSON.stringify(m.payload ?? null).slice(0, 80)}`;
}

async function openClient(port: number) {
  for (let i = 0; i < 100; i++) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        // The bridge admits only ProPulse pages (#5647); this is the dev app.
        origin: "http://localhost:5173",
      });
      // Attach before `open` resolves: anything the bridge sends in that
      // gap (welcome, the seeded status, an early ack) is otherwise lost
      // for good, and the next waitFor sits out the full 20 s (04e1d4f
      // watch note: 3/3 fail pinned with load, 3/3 pass with this order).
      const messages: Envelope[] = [];
      ws.on("message", (d) => messages.push(JSON.parse(d.toString())));
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      // 20 s, not 10 s: the longest waits chain a cold bridge boot, a
      // 2 s rotctld identity probe and a 5 s controller connect, each of
      // which a loaded CI runner can stretch several-fold (locally the
      // whole file takes ~2.5 s). A genuinely wedged bridge still fails
      // here, now with the evidence intact (see describeEnvelope).
      const waitFor = (pred: (m: Envelope) => boolean, ms = 20_000) =>
        new Promise<Envelope>((resolve, reject) => {
          const start = Date.now();
          const tick = () => {
            const found = messages.find(pred);
            if (found) return resolve(found);
            if (Date.now() - start > ms) {
              return reject(
                new Error(
                  `timed out after ${ms}ms with ${messages.length} messages seen; saw ${messages.map(describeEnvelope).join(" | ")}`,
                ),
              );
            }
            setTimeout(tick, 25);
          };
          tick();
        });
      const request = (type: string, payload: unknown = {}) => {
        const id = `${type}-${Math.random().toString(36).slice(2)}`;
        ws.send(JSON.stringify({ type, id, payload, timestamp: Date.now() }));
        return waitFor((m) => m.id === id);
      };
      return { messages, waitFor, request, close: () => ws.close() };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("bridge did not start");
}

function startBridge(env: NodeJS.ProcessEnv): ChildProcess {
  const { BRIDGE_ROTOR: _drop, ...rest } = process.env;
  return spawn(process.execPath, [SERVER], {
    env: { ...rest, ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
}

function stopBridge(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });
}

test("the bridge finds a rotator without BRIDGE_ROTOR, and never drives a rig daemon", async (t) => {
  const rotator = await startFakeDaemon(ROTATOR);
  const rig = await startFakeDaemon(RIG_DAEMON);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-rotor-"));
  const env = {
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
    BRIDGE_DATA_DIR: dataDir,
    HAMLIB_BIN_DIR: dataDir,
    // A rig daemon where the rotator would be (WFView's 4533, for instance).
    ROTCTLD_HOST: "127.0.0.1",
    ROTCTLD_PORT: String(rig.port),
  };
  let bridge = startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    await rotator.close();
    await rig.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  let client = await openClient(Number(env.BRIDGE_PORT));
  const welcome = await client.waitFor((m) => m.type === "bridge.welcome");
  assert.ok(
    (welcome.payload.capabilities as string[]).includes("rotor"),
    "rotor support is on by default",
  );

  const notFound = await client.request("rotor.detect");
  assert.deepEqual(notFound.payload, {
    found: false,
    endpoint: `127.0.0.1:${rig.port}`,
  });
  const refused = await client.request("rotor.setHeading", { azimuth: 268 });
  assert.equal(refused.type, "error");
  assert.equal(refused.payload.code, "ROTOR_UNAVAILABLE");
  assert.equal(
    refused.payload.message,
    `No rotator found at 127.0.0.1:${rig.port}`,
  );
  assert.ok(
    rig.received.length > 0 && rig.received.every((c) => c === "\\dump_caps"),
    `the rig daemon was only asked who it is: ${rig.received.join(", ")}`,
  );

  // Point the bridge at the real rotator at runtime.
  const configured = await client.request("rotor.configure", {
    host: "127.0.0.1",
    port: rotator.port,
  });
  assert.deepEqual(configured.payload, {
    found: true,
    endpoint: `127.0.0.1:${rotator.port}`,
    model: "Hamlib Dummy",
  });
  await client.waitFor(
    (m) =>
      m.type === "rotor.status" &&
      m.payload.connected === true &&
      m.payload.model === "Hamlib Dummy",
  );
  const turned = await client.request("rotor.setHeading", { azimuth: 268 });
  assert.equal(turned.type, "rotor.setHeading.ack");
  assert.ok(rotator.received.includes("P 268.00 0.00"));

  // The choice outlives the bridge.
  assert.ok(existsSync(path.join(dataDir, "rotor.json")));
  client.close();
  await stopBridge(bridge);
  bridge = startBridge(env);
  client = await openClient(Number(env.BRIDGE_PORT));
  await client.waitFor(
    (m) =>
      m.type === "rotor.status" &&
      m.payload.connected === true &&
      m.payload.endpoint === `127.0.0.1:${rotator.port}`,
  );
  client.close();
});

test("a configure that lands mid-probe asks the new endpoint", async (t) => {
  // A stored endpoint that loads after the first probe started, or a
  // configure like this one, moves the endpoint while a probe is in flight.
  // Joining that stale probe answered the new endpoint without ever asking
  // it, so a restarted bridge sat disconnected until the next 30 s sweep
  // (tip 04e1d4f, #5181). The silent daemon keeps the connect-time probe in
  // flight for the whole 2 s cap; the configure must still find the real
  // rotator right away.
  const silent = await startFakeDaemon({});
  const rotator = await startFakeDaemon(ROTATOR);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-rotor-reprobe-"));
  const env = {
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
    BRIDGE_DATA_DIR: dataDir,
    HAMLIB_BIN_DIR: dataDir,
    ROTCTLD_HOST: "127.0.0.1",
    ROTCTLD_PORT: String(silent.port),
  };
  const bridge = startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    await silent.close();
    await rotator.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const client = await openClient(Number(env.BRIDGE_PORT));
  await client.waitFor((m) => m.type === "bridge.welcome");
  const configured = await client.request("rotor.configure", {
    host: "127.0.0.1",
    port: rotator.port,
  });
  assert.deepEqual(configured.payload, {
    found: true,
    endpoint: `127.0.0.1:${rotator.port}`,
    model: "Hamlib Dummy",
  });
  await client.waitFor(
    (m) =>
      m.type === "rotor.status" &&
      m.payload.connected === true &&
      m.payload.model === "Hamlib Dummy",
  );
  client.close();
});

test("BRIDGE_ROTOR=0 keeps rotor control off", async (t) => {
  const rotator = await startFakeDaemon(ROTATOR);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-rotor-off-"));
  const env = {
    BRIDGE_PORT: String(await freePort()),
    BRIDGE_STATIC_PORT: String(await freePort()),
    BRIDGE_DATA_DIR: dataDir,
    HAMLIB_BIN_DIR: dataDir,
    BRIDGE_ROTOR: "0",
    ROTCTLD_PORT: String(rotator.port),
  };
  const bridge = startBridge(env);
  t.after(async () => {
    await stopBridge(bridge);
    await rotator.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const client = await openClient(Number(env.BRIDGE_PORT));
  const welcome = await client.waitFor((m) => m.type === "bridge.welcome");
  assert.equal(
    (welcome.payload.capabilities as string[]).includes("rotor"),
    false,
  );
  const refused = await client.request("rotor.detect");
  assert.equal(
    refused.payload.message,
    "Rotor control is off (BRIDGE_ROTOR=0)",
  );
  assert.deepEqual(rotator.received, [], "nothing was sent to the rotator");
  client.close();
});
