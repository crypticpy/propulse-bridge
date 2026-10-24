/**
 * Managed rotctld (#5063) against fixtures recorded from Hamlib 4.6.5:
 * `rotctl -l`, and fixtures/fake-rotctld.mjs for the daemon itself.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { catScanSkipPorts } from "../catProbe.js";
import {
  buildRotctldArgs,
  ManagedRotctld,
  parseManagedRotatorConfig,
  probeRotctld,
  rotctldRejectsConfig,
  type ManagedRotctldStatus,
} from "./managedRotctld.js";
import { parseRigctlModelList } from "./models.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.resolve(HERE, "../../src/hamlib/fixtures");
const FAKE_ROTCTLD = path.join(FIXTURES, "fake-rotctld.mjs");

test("parses the rotator list rotctl -l prints", () => {
  const models = parseRigctlModelList(
    readFileSync(path.join(FIXTURES, "rotctl-l-4.6.5.txt"), "utf-8"),
  );
  assert.equal(models.length, 57);
  assert.deepEqual(models[0], {
    id: 1,
    manufacturer: "Hamlib",
    model: "Dummy",
    version: "20220531.0",
    status: "Stable",
    macro: "ROT_MODEL_DUMMY",
  });
  assert.equal(models.find((m) => m.id === 603)?.model, "GS-232B");
});

test("rotctld arguments listen on 127.0.0.1 only", () => {
  assert.deepEqual(
    buildRotctldArgs({ model: 603, device: "/dev/ttyUSB0", baud: 9600 }, 4600),
    [
      "-m",
      "603",
      "-T",
      "127.0.0.1",
      "-t",
      "4600",
      "-r",
      "/dev/ttyUSB0",
      "-s",
      "9600",
    ],
  );
  assert.deepEqual(buildRotctldArgs({ model: 1 }, 4600), [
    "-m",
    "1",
    "-T",
    "127.0.0.1",
    "-t",
    "4600",
  ]);
});

test("validates a rotator config from a client or the stored file", () => {
  assert.deepEqual(parseManagedRotatorConfig({ model: "603", baud: "9600" }), {
    ok: true,
    config: { model: 603, baud: 9600 },
  });
  assert.equal(parseManagedRotatorConfig({ model: 0 }).ok, false);
  assert.equal(parseManagedRotatorConfig({ model: 1, baud: 7 }).ok, false);
  assert.equal(
    parseManagedRotatorConfig({ model: 1, device: "/dev/tty\u0000" }).ok,
    false,
  );
  assert.equal(parseManagedRotatorConfig(null).ok, false);
});

test("a missing serial port is retried; an unknown model is not", () => {
  // Both exit 2 in Hamlib 4.6.5 (recorded).
  assert.equal(
    rotctldRejectsConfig(2, [
      "Unknown rot num 99999, or initialization error.",
      "Please check with --list option.",
    ]),
    true,
  );
  assert.equal(
    rotctldRejectsConfig(2, [
      "serial_open: Unable to open /dev/ttyUSB9 - No such file or directory",
      "IO error",
    ]),
    false,
  );
  assert.equal(rotctldRejectsConfig(1, []), false);
});

test("the CAT scan leaves the managed rotctld's port alone", () => {
  assert.deepEqual(
    catScanSkipPorts({
      icomRadios: [],
      rotator: { heldPorts: () => ["/dev/ttyUSB3"] },
    }),
    ["/dev/ttyUSB3"],
  );
});

// ---------------------------------------------------------------------------
// Supervisor against the recorded-behaviour fake rotctld
// ---------------------------------------------------------------------------

function fakeSpawner(env: NodeJS.ProcessEnv = {}) {
  return (_file: string, args: string[]) =>
    spawn(process.execPath, [FAKE_ROTCTLD, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...env },
    });
}

function until(
  managed: ManagedRotctld,
  pred: (s: ManagedRotctldStatus) => boolean,
  ms = 5_000,
): Promise<ManagedRotctldStatus> {
  const states: string[] = [];
  return new Promise((resolve, reject) => {
    const current = managed.getStatus();
    if (pred(current)) return resolve(current);
    const timer = setTimeout(
      () => reject(new Error(`timed out; states: ${states.join(" → ")}`)),
      ms,
    );
    const off = managed.onStatus((s) => {
      states.push(s.state);
      if (pred(s)) {
        clearTimeout(timer);
        off();
        resolve(s);
      }
    });
  });
}

const FAST = {
  readyTimeoutMs: 1_500,
  readyPollMs: 50,
  healthIntervalMs: 100,
  backoffMs: [100, 200],
  probeTimeoutMs: 200,
};

test("starts rotctld for the chosen rotator and stops it", async (t) => {
  const managed = new ManagedRotctld("rotctld", { spawn: fakeSpawner() }, FAST);
  t.after(() => managed.stop());
  const ready: number[] = [];
  managed.onReady((port) => ready.push(port));

  await managed.start({ model: 1 });
  const running = await until(managed, (s) => s.state === "running");
  assert.ok(running.port && running.pid);
  assert.deepEqual(ready, [running.port]);
  assert.equal(await probeRotctld(running.port), true);

  await managed.stop();
  assert.deepEqual(managed.getStatus(), { state: "stopped", restarts: 0 });
  assert.equal(await probeRotctld(running.port, 300), false);
});

test("an unplugged controller is retried until it is plugged in", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rotctld-"));
  const unplugged = path.join(dir, "unplugged");
  writeFileSync(unplugged, "");
  const managed = new ManagedRotctld(
    "rotctld",
    { spawn: fakeSpawner({ FAKE_ROTCTLD_MISSING_UNTIL: unplugged }) },
    FAST,
  );
  t.after(async () => {
    await managed.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  await managed.start({ model: 603, device: "/dev/ttyUSB0" });
  const waiting = await until(
    managed,
    (s) => s.state === "radio-not-answering",
  );
  assert.match(
    waiting.reason ?? "",
    /rotctld exited \(code 2\): serial_open: Unable to open \/dev\/ttyUSB0/,
  );
  assert.ok(waiting.retryInMs);

  rmSync(unplugged);
  const running = await until(managed, (s) => s.state === "running");
  assert.ok(running.restarts >= 1);
});

test("an unknown rotator model fails without retrying", async (t) => {
  const managed = new ManagedRotctld("rotctld", { spawn: fakeSpawner() }, FAST);
  t.after(() => managed.stop());
  await managed.start({ model: 99999 });
  const failed = await until(managed, (s) => s.state === "failed");
  assert.equal(
    failed.reason,
    "Unknown rot num 99999, or initialization error.",
  );
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(managed.getStatus().state, "failed", "no retry");
});
