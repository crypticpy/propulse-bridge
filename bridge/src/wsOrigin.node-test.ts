/**
 * The real `dist/server.js` refuses WebSocket upgrades from pages that are
 * not ProPulse (#5647). Browsers apply no CORS to WebSockets, so without this
 * any site open in the operator's browser could drive the rig.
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

const SERVER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "server.js",
);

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

type Outcome =
  { kind: "welcome" } | { kind: "closed"; code: number; reason: string };

/** Connect with the given headers and report whether the bridge let us in. */
function attempt(
  port: number,
  headers: Record<string, string>,
): Promise<Outcome> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    ws.on("message", (data) => {
      const m = JSON.parse(data.toString()) as { type: string };
      if (m.type === "bridge.welcome") {
        ws.close();
        resolve({ kind: "welcome" });
      }
    });
    ws.once("close", (code, reason) =>
      resolve({ kind: "closed", code, reason: reason.toString() }),
    );
    ws.once("error", reject);
  });
}

async function waitListening(port: number): Promise<void> {
  for (let i = 0; i < 150; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
        headers: { Origin: "http://localhost:5173" },
      });
      ws.once("open", () => {
        ws.close();
        resolve(true);
      });
      ws.once("error", () => resolve(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("bridge did not start");
}

test("the bridge admits ProPulse origins and refuses every other page", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "bridge-origin-"));
  const port = await freePort();
  const staticPort = await freePort();
  const bridge = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      BRIDGE_DATA_DIR: dataDir,
      BRIDGE_PORT: String(port),
      BRIDGE_STATIC_PORT: String(staticPort),
      BRIDGE_ROTOR: "0",
      BRIDGE_ALLOWED_ORIGINS: "https://shack.example.org",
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
  await waitListening(port);

  for (const origin of [
    "https://propulse.cloud",
    `http://127.0.0.1:${staticPort}`,
    `http://localhost:${staticPort}`,
    "http://localhost:5173",
    "https://shack.example.org",
  ]) {
    assert.deepEqual(
      await attempt(port, { Origin: origin }),
      { kind: "welcome" },
      origin,
    );
  }

  const refusedOrigin = {
    kind: "closed",
    code: 1008,
    reason: "Origin not allowed",
  };
  assert.deepEqual(
    await attempt(port, { Origin: "https://evil.example" }),
    refusedOrigin,
  );
  assert.deepEqual(await attempt(port, {}), refusedOrigin, "missing Origin");
  assert.deepEqual(
    await attempt(port, {
      Host: "evil.example:9867",
      Origin: "http://localhost:5173",
    }),
    { kind: "closed", code: 1008, reason: "Host not allowed" },
  );
});
