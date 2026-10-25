/**
 * Every message type the bridge declares in `MessageTypes` is either one it
 * sends or one it handles (#5016). The test sends each client message to the
 * real `dist/server.js` and fails on any `UNKNOWN_MESSAGE_TYPE` answer, so a
 * declaration with no handler (as `rig.setRIT` and its siblings were) cannot
 * come back unnoticed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { MessageTypes } from "./types.js";

const SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "server.js",
);

/** Types only the bridge sends; a client never sends these. */
const SENT_BY_BRIDGE = new Set<string>([
  MessageTypes.BRIDGE_PONG,
  MessageTypes.CLUSTER_SPOT,
  MessageTypes.CLUSTER_STATUS,
  MessageTypes.WSJTX_HEARTBEAT,
  MessageTypes.WSJTX_STATUS,
  MessageTypes.WSJTX_DECODE,
  MessageTypes.WSJTX_QSO_LOGGED,
  MessageTypes.WSJTX_CLEAR,
  MessageTypes.FT8_TX_STATUS,
  MessageTypes.RIG_BAND_CHANGED,
]);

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

async function connect(
  port: number,
  onMessage: (data: WebSocket.RawData) => void,
): Promise<WebSocket> {
  for (let i = 0; i < 100; i++) {
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        // The bridge admits only ProPulse pages (#5647); this is the dev app.
        origin: "http://localhost:5173",
      });
      // Attach before `open` resolves: ws hands on a frame that arrived with
      // the upgrade response (the welcome) on nextTick, ahead of the promise
      // continuation, so a listener added after the await never sees it (as
      // in rotorDetect.node-test.ts, #5194).
      ws.on("message", onMessage);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", resolve);
        ws.once("error", reject);
      });
      return ws;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error("bridge did not start");
}

test("every declared client message has a handler in the bridge", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-types-"));
  const port = await freePort();
  const bridge = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      BRIDGE_DATA_DIR: dataDir,
      BRIDGE_PORT: String(port),
      BRIDGE_STATIC_PORT: String(await freePort()),
      BRIDGE_ROTOR: "0",
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
  t.after(async () => {
    if (bridge.exitCode === null) {
      await new Promise<void>((resolve) => {
        bridge.once("exit", () => resolve());
        bridge.kill("SIGTERM");
      });
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  const unknown: string[] = [];
  let capabilities: string[] | undefined;
  let ponged: () => void = () => undefined;
  const pong = new Promise<void>((resolve) => (ponged = resolve));
  const ws = await connect(port, (data) => {
    const m = JSON.parse(data.toString()) as {
      type: string;
      id?: string;
      payload?: { code?: string; capabilities?: string[] };
    };
    if (m.type === "bridge.welcome") capabilities = m.payload?.capabilities;
    if (m.type === "error" && m.payload?.code === "UNKNOWN_MESSAGE_TYPE") {
      unknown.push(m.id ?? "?");
    }
    if (m.type === MessageTypes.BRIDGE_PONG && m.id === "barrier") ponged();
  });

  const send = (type: string, id: string) =>
    ws.send(
      JSON.stringify({ type, id, payload: {}, ts: new Date().toISOString() }),
    );
  const sent = Object.values(MessageTypes).filter(
    (type) => !SENT_BY_BRIDGE.has(type),
  );
  for (const type of sent) send(type, type);
  // The bridge answers an unknown type synchronously, in order, so every
  // such answer has arrived once the pong for a later ping has.
  send(MessageTypes.BRIDGE_PING, "barrier");
  await pong;
  ws.close();

  assert.ok(sent.length > 20, `sent ${sent.length} types`);
  assert.deepEqual(unknown, []);
  // The welcome names only what the bridge does: no multi-op contest (#5143).
  assert.ok(capabilities?.includes("rig"), "welcome received");
  assert.ok(!capabilities?.includes("contest"), "contest is not built");
});
