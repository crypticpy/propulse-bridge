/**
 * The bridge never leaves a transmitter keyed (#5164). Through the real
 * `dist/server.js` against a rigctld stand-in that answers with replies
 * recorded from Hamlib 4.6.5 `rigctld -m 1 -P RIG` (see rig.node-test.ts):
 *
 * - stopping the bridge during FT8 TX with no browser connected still sends
 *   `T 0` before the process exits (SIGTERM, SIGINT and SIGHUP);
 * - a PTT release the radio fails at the end of an FT8 transmission is
 *   tried again;
 * - a message the bridge cannot read is answered with an error and the
 *   bridge keeps running.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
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
  "T 1": "RPRT 0\n",
  "T 0": "RPRT 0\n",
};

/** rigctld's answer when the radio does not reply (RIG_ETIMEOUT). */
const RPRT_TIMEOUT = "RPRT -5\n";

interface FakeRigctld {
  port: number;
  received: string[];
  /** Replies used once, in order, before the recorded one. */
  firstReplies: Map<string, string[]>;
  close(): Promise<void>;
}

async function startFakeRigctld(): Promise<FakeRigctld> {
  const received: string[] = [];
  const firstReplies = new Map<string, string[]>();
  const sockets = new Set<Socket>();
  let ptt = "0\n";
  const server: Server = createServer((socket) => {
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
        received.push(cmd);
        let reply =
          firstReplies.get(cmd)?.shift() ??
          RIGCTLD_DUMMY_CAT_PTT[cmd] ??
          "RPRT -4\n";
        if (cmd === "t") reply = ptt;
        if ((cmd === "T 1" || cmd === "T 0") && reply === "RPRT 0\n") {
          ptt = cmd === "T 1" ? "1\n" : "0\n";
        }
        if (!socket.destroyed) socket.write(reply);
        nl = buffer.indexOf("\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    firstReplies,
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
      const waitFor = (pred: (m: Envelope) => boolean, ms = 10_000) =>
        new Promise<Envelope>((resolve, reject) => {
          const start = Date.now();
          const tick = () => {
            const found = messages.find(pred);
            if (found) return resolve(found);
            if (Date.now() - start > ms) {
              return reject(
                new Error(`timed out; saw ${messages.map((m) => m.type)}`),
              );
            }
            setTimeout(tick, 20);
          };
          tick();
        });
      const sendRaw = (raw: string) => ws.send(raw);
      const request = (type: string, payload: unknown = {}) => {
        const id = `${type}-${Math.random().toString(36).slice(2)}`;
        sendRaw(JSON.stringify({ type, id, payload, ts: new Date().toISOString() }));
        return waitFor((m) => m.id === id);
      };
      const close = () =>
        new Promise<void>((resolve) => {
          ws.once("close", () => resolve());
          ws.close();
        });
      return { messages, waitFor, request, sendRaw, close };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("bridge did not start");
}

async function startBridge(t: test.TestContext) {
  const rigctld = await startFakeRigctld();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-ptt-"));
  const port = await freePort();
  const bridge: ChildProcess = spawn(process.execPath, [SERVER], {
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
  const exited = new Promise<number | null>((resolve) =>
    bridge.once("exit", (code) => resolve(code)),
  );
  t.after(async () => {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await exited;
    }
    await rigctld.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const client = await openClient(port);
  const connected = await client.request("rig.connect", {
    backend: "hamlib",
    host: "127.0.0.1",
    port: rigctld.port,
  });
  assert.equal(connected.payload.connected, true);
  return { rigctld, bridge, exited, client };
}

const lastPtt = (received: string[]) =>
  received.filter((c) => c === "T 1" || c === "T 0").at(-1);

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  test(`${signal} during FT8 TX with no browser connected releases PTT before exiting`, async (t) => {
    const { rigctld, bridge, exited, client } = await startBridge(t);

    const tx = await client.request("ft8.tx.start", { durationMs: 15_000 });
    assert.equal(tx.type, "ft8.tx.start.ack");
    assert.equal(lastPtt(rigctld.received), "T 1");

    await client.close();
    bridge.kill(signal);
    await exited;

    assert.equal(lastPtt(rigctld.received), "T 0", "the radio was left keyed");
  });
}

test("a PTT release the radio fails at the end of FT8 TX is tried again", async (t) => {
  const { rigctld, client } = await startBridge(t);
  rigctld.firstReplies.set("T 0", [RPRT_TIMEOUT]);

  const tx = await client.request("ft8.tx.start", { durationMs: 1_000 });
  assert.equal(tx.type, "ft8.tx.start.ack");
  await client.waitFor(
    (m) => m.type === "ft8.tx.status" && m.payload.active === false,
  );
  const start = Date.now();
  while (rigctld.received.filter((c) => c === "T 0").length < 2) {
    assert.ok(Date.now() - start < 5_000, "no second T 0 after the failure");
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(lastPtt(rigctld.received), "T 0");
});

test("a message with an unreadable timestamp is refused and the bridge keeps running", async (t) => {
  const { bridge, client } = await startBridge(t);

  client.sendRaw(
    JSON.stringify({ type: "bridge.ping", id: "bad", payload: {}, timestamp: 1e16 }),
  );
  const refused = await client.waitFor((m) => m.id === "bad" || m.type === "error");
  assert.equal(refused.type, "error");

  const pong = await client.request("bridge.ping");
  assert.equal(pong.type, "bridge.pong");
  assert.equal(bridge.exitCode, null);
});
