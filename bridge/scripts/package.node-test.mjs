/**
 * Runs the packaged bridge (#5059) the way a user would: the executable and
 * its serialport.node copied to a folder of their own, no Node, no npm, no
 * repo around it.
 *
 *   npm run test:package    (builds the package first, then runs this)
 *
 * Proves: it starts; bridge.welcome reports bridge/package.json's version;
 * the serialport native binding loads beside the executable (and that the
 * package refuses to start without it); serialport lists ports; the /api
 * routes are inside the executable.
 *
 * Deliberately not here: devices:scan. It opens and probes every serial
 * port on the machine, which on a developer's desk means their radio.
 * hamlib.ports lists ports without opening any.
 */

import { after, before, test } from "node:test";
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
const pkg = JSON.parse(
  fs.readFileSync(path.join(bridgeDir, "package.json"), "utf8"),
);
const OS_NAMES = { linux: "linux", darwin: "macos", win32: "windows" };
const packageDir = path.join(
  bridgeDir,
  "package-out",
  `propulse-bridge-${OS_NAMES[process.platform]}-${process.arch}`,
);
const exeName =
  process.platform === "win32" ? "propulse-bridge.exe" : "propulse-bridge";

const tempRoots = [];
/** Running executables, each with a promise that settles when it has exited. */
const children = new Map();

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

/** Copy the package to a fresh folder; `omit` leaves files out. */
function installPackage({ omit = [] } = {}) {
  assert.ok(
    fs.existsSync(path.join(packageDir, exeName)),
    `no package at ${packageDir}; run \`npm run package\` in bridge/`,
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "propulse-bridge-pkg-"));
  tempRoots.push(root);
  const appDir = path.join(root, "app");
  fs.mkdirSync(appDir);
  for (const name of fs.readdirSync(packageDir)) {
    if (!omit.includes(name))
      fs.cpSync(path.join(packageDir, name), path.join(appDir, name));
  }
  fs.mkdirSync(path.join(root, "data"));
  return { root, appDir, dataDir: path.join(root, "data") };
}

/** Start the executable; resolves once its WebSocket port accepts, or rejects with its output if it exits. */
async function startBridge(install) {
  const port = await freePort();
  const staticPort = await freePort();
  const child = spawn(path.join(install.appDir, exeName), [], {
    cwd: install.root,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: install.root,
      USERPROFILE: install.root,
      BRIDGE_DATA_DIR: install.dataDir,
      BRIDGE_PORT: String(port),
      BRIDGE_STATIC_PORT: String(staticPort),
      BRIDGE_ROTOR: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  children.set(child, exited);
  child.once("exit", () => children.delete(child));

  const deadline = Date.now() + 15_000;
  for (;;) {
    const result = await Promise.race([
      exited.then((e) => ({ exited: e })),
      new Promise((resolve) => {
        const socket = net.connect(port, "127.0.0.1");
        socket.once("connect", () => {
          socket.destroy();
          resolve({ listening: true });
        });
        socket.once("error", () => setTimeout(() => resolve({}), 100));
      }),
    ]);
    if (result.exited) {
      const error = new Error(
        `bridge exited (${JSON.stringify(result.exited)}) before listening:\n${output}`,
      );
      error.output = output;
      throw error;
    }
    if (result.listening) break;
    if (Date.now() > deadline)
      throw new Error(`bridge did not listen within 15 s:\n${output}`);
  }
  return { child, port, staticPort, output: () => output, exited };
}

/** Open a WebSocket and collect messages; `next(pred)` waits for a matching one. */
async function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, {
    // The bridge admits only ProPulse pages (#5647); this is the dev app.
    origin: "http://localhost:5173",
  });
  const seen = [];
  const waiters = [];
  ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    seen.push(msg);
    for (const w of [...waiters]) {
      if (w.pred(msg)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(msg);
      }
    }
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  const next = (pred, label, ms = 20_000) => {
    const hit = seen.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`no ${label} within ${ms} ms`)),
        ms,
      );
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  };
  return { ws, next };
}

let bridge;
let install;

before(async () => {
  install = installPackage();
  fs.mkdirSync(path.join(install.appDir, "frontend-dist"));
  fs.writeFileSync(
    path.join(install.appDir, "frontend-dist", "index.html"),
    "<!doctype html><title>package test</title>",
  );
  bridge = await startBridge(install);
});

after(async () => {
  // Windows will not delete a folder while the executable in it still runs,
  // so wait for every child to be gone before removing the installs.
  const running = [...children];
  for (const [child] of running) child.kill("SIGTERM");
  await Promise.all(running.map(([, exited]) => exited));
  for (const root of tempRoots)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

test("bridge.welcome reports the version in bridge/package.json", async () => {
  const { ws, next } = await connect(bridge.port);
  try {
    const welcome = await next(
      (m) => m.type === "bridge.welcome",
      "bridge.welcome",
    );
    assert.equal(welcome.payload.serverVersion, pkg.version);
    assert.equal(
      welcome.payload.staticServerUrl,
      `http://127.0.0.1:${bridge.staticPort}`,
    );
  } finally {
    ws.close();
  }
});

test("serialport works inside the package: hamlib.ports lists serial ports", async () => {
  const { ws, next } = await connect(bridge.port);
  try {
    await next((m) => m.type === "bridge.welcome", "bridge.welcome");
    ws.send(
      JSON.stringify({
        type: "hamlib.ports",
        id: "ports-1",
        payload: {},
        ts: new Date().toISOString(),
      }),
    );
    const reply = await next(
      (m) => m.type === "hamlib.ports.ack",
      "hamlib.ports.ack",
    );
    assert.ok(
      Array.isArray(reply.payload?.ports),
      `unexpected reply ${JSON.stringify(reply)}`,
    );
    assert.doesNotMatch(bridge.output(), /Could not list serial ports/);
  } finally {
    ws.close();
  }
});

test("without serialport.node beside it the package refuses to start, naming the file", async () => {
  const broken = installPackage({ omit: ["serialport.node"] });
  await assert.rejects(startBridge(broken), (error) => {
    assert.match(
      error.output ?? error.message,
      /serialport native binding could not be loaded from .*serialport\.node/,
    );
    return true;
  });
});

test("frontend-dist beside the executable is served, and /api routes are built in", async () => {
  const base = `http://127.0.0.1:${bridge.staticPort}`;
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /package test/);

  // 404 "not available" comes from the bundled route table; a package
  // without the routes answers 503 "API routes not built".
  const api = await fetch(`${base}/api/__propulse_package_probe`);
  assert.equal(api.status, 404, await api.clone().text());
  assert.match((await api.json()).error, /Route not available on the bridge/);
});

test("the executable embeds no path from the build machine", () => {
  // The SEA blob records the main script's path as given in sea-config.json;
  // an absolute one leaks the builder's home folder into every download and
  // makes the executable differ by checkout location.
  const exe = fs.readFileSync(path.join(packageDir, exeName));
  const repoRoot = path.resolve(bridgeDir, "..");
  assert.equal(
    exe.indexOf(Buffer.from(repoRoot)),
    -1,
    `${exeName} contains the build path ${repoRoot}`,
  );
});

test("the package refuses a WebSocket from a page that is not ProPulse (#5647)", async () => {
  const closed = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, {
      origin: "https://evil.example",
    });
    ws.on("message", (raw) =>
      reject(new Error(`unknown Origin was admitted: ${String(raw)}`)),
    );
    ws.once("close", (code, reason) =>
      resolve({ code, reason: reason.toString() }),
    );
    ws.once("error", reject);
  });
  assert.deepEqual(closed, { code: 1008, reason: "Origin not allowed" });
});

test("the bridge is still running after all of the above", () => {
  assert.equal(bridge.child.exitCode, null, bridge.output());
});
