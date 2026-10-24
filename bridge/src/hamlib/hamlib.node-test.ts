import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  hamlibInstallHint,
  locateHamlibTools,
  type LocateDeps,
} from "./binary.js";
import {
  ManagedRigctld,
  buildRigctldArgs,
  parseManagedRigConfig,
  pickFailureLine,
  probeRigctld,
  type ManagedRigctldStatus,
} from "./managedRigctld.js";
import { parseRigctlModelList } from "./models.js";
import { HamlibService } from "./service.js";
import {
  catScanSkipPorts,
  scanForCatRadios,
  type CatLinkOpener,
} from "../catProbe.js";
import { reapOrphanedRigctld, recordRigctldPid } from "./orphan.js";
import {
  clearManagedRigConfig,
  loadManagedRigConfig,
  saveManagedRigConfig,
} from "./store.js";

// Tests run from dist/hamlib/; the recordings stay in src/hamlib/fixtures/.
const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../src/hamlib/fixtures",
);
/** `rigctl -l` from Hamlib 4.6.5 on agent-vm, 2026-10-17 (314 models). */
const MODEL_LIST = readFileSync(
  path.join(FIXTURES, "rigctl-l-4.6.5.txt"),
  "utf-8",
);
const FAKE_RIGCTLD = path.join(FIXTURES, "fake-rigctld.mjs");

// ---------------------------------------------------------------------------
// Model list
// ---------------------------------------------------------------------------

test("parses every model in the recorded Hamlib 4.6.5 list", () => {
  const models = parseRigctlModelList(MODEL_LIST);
  assert.equal(models.length, 314);
  assert.deepEqual(
    models.find((m) => m.id === 3073),
    {
      id: 3073,
      manufacturer: "Icom",
      model: "IC-7300",
      version: "20250517.14",
      status: "Stable",
      macro: "RIG_MODEL_IC7300",
    },
  );
  assert.equal(models.find((m) => m.id === 1035)?.model, "FT-991");
  assert.equal(models.find((m) => m.id === 2031)?.model, "TS-590S");
  // FLRig prints no Model; the manufacturer column names it.
  assert.deepEqual(
    {
      mfg: models.find((m) => m.id === 4)?.manufacturer,
      model: models.find((m) => m.id === 4)?.model,
    },
    { mfg: "FLRig", model: "FLRig" },
  );
  // Model names with spaces and punctuation survive.
  assert.equal(models.find((m) => m.id === 5)?.model, "TRXManager 5.7.630+");
});

test("parses a list without the Macro column (older Hamlib)", () => {
  const lines = MODEL_LIST.split("\n");
  const cut = lines[0].indexOf("Macro");
  const trimmed = lines.map((l) => l.slice(0, cut).trimEnd()).join("\n");
  const models = parseRigctlModelList(trimmed);
  assert.equal(models.length, 314);
  assert.equal(models.find((m) => m.id === 3073)?.macro, undefined);
  assert.equal(models.find((m) => m.id === 3073)?.status, "Stable");
});

test("returns no models for output that is not a model list", () => {
  assert.deepEqual(parseRigctlModelList(""), []);
  assert.deepEqual(parseRigctlModelList("rigctl: command not found\n"), []);
});

// ---------------------------------------------------------------------------
// Locating the binaries
// ---------------------------------------------------------------------------

function fakeFs(
  platform: NodeJS.Platform,
  files: string[],
  env: NodeJS.ProcessEnv,
  dirs: Record<string, string[]> = {},
): LocateDeps {
  const set = new Set(files);
  return {
    platform,
    env,
    isExecutable: (f) => set.has(f),
    listDir: (d) => dirs[d] ?? [],
  };
}

test("finds rigctld on PATH before the platform directories", () => {
  const deps = fakeFs(
    "linux",
    ["/opt/hl/bin/rigctld", "/usr/bin/rigctld", "/usr/bin/rigctl"],
    {
      PATH: "/opt/hl/bin:/usr/bin",
    },
  );
  assert.deepEqual(locateHamlibTools(undefined, deps), {
    rigctld: "/opt/hl/bin/rigctld",
    rigctl: "/usr/bin/rigctl",
  });
});

test("an explicit directory wins over PATH", () => {
  const deps = fakeFs("linux", ["/custom/rigctld", "/usr/bin/rigctld"], {
    PATH: "/usr/bin",
  });
  assert.equal(locateHamlibTools("/custom", deps).rigctld, "/custom/rigctld");
  const viaEnv = fakeFs("linux", ["/env/rigctld", "/usr/bin/rigctld"], {
    PATH: "/usr/bin",
    HAMLIB_BIN_DIR: "/env",
  });
  assert.equal(locateHamlibTools(undefined, viaEnv).rigctld, "/env/rigctld");
});

test("finds Homebrew's rigctld on macOS when PATH lacks it (launchd)", () => {
  const deps = fakeFs("darwin", ["/opt/homebrew/bin/rigctld"], {
    PATH: "/usr/bin:/bin",
  });
  assert.equal(
    locateHamlibTools(undefined, deps).rigctld,
    "/opt/homebrew/bin/rigctld",
  );
});

test("finds the newest Hamlib under Program Files on Windows", () => {
  const deps = fakeFs(
    "win32",
    [
      "C:\\Program Files\\hamlib-w64-4.6.5\\bin\\rigctld.exe",
      "C:\\Program Files\\hamlib-w64-4.5.5\\bin\\rigctld.exe",
    ],
    { Path: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
    {
      "C:\\Program Files": [
        "Common Files",
        "hamlib-w64-4.5.5",
        "hamlib-w64-4.6.5",
      ],
    },
  );
  assert.equal(
    locateHamlibTools(undefined, deps).rigctld,
    "C:\\Program Files\\hamlib-w64-4.6.5\\bin\\rigctld.exe",
  );
});

test("picks the newest Hamlib by version number, not by text (#5433)", () => {
  const deps = fakeFs(
    "win32",
    [
      "C:\\Program Files\\hamlib-w64-4.6.5\\bin\\rigctld.exe",
      "C:\\Program Files\\hamlib-w64-4.10.0\\bin\\rigctld.exe",
    ],
    { Path: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
    { "C:\\Program Files": ["hamlib-w64-4.6.5", "hamlib-w64-4.10.0"] },
  );
  assert.equal(
    locateHamlibTools(undefined, deps).rigctld,
    "C:\\Program Files\\hamlib-w64-4.10.0\\bin\\rigctld.exe",
  );
});

test("the Windows install hint names HAMLIB_BIN_DIR for a zip unpacked elsewhere (#5433)", () => {
  assert.match(hamlibInstallHint("win32"), /HAMLIB_BIN_DIR/);
});

test("reports nothing when Hamlib is not installed, with a platform hint", () => {
  assert.deepEqual(
    locateHamlibTools(undefined, fakeFs("linux", [], { PATH: "/usr/bin" })),
    {},
  );
  assert.match(hamlibInstallHint("darwin"), /brew install hamlib/);
  assert.match(hamlibInstallHint("linux"), /libhamlib-utils/);
});

// ---------------------------------------------------------------------------
// Config and arguments
// ---------------------------------------------------------------------------

test("validates a managed rig config", () => {
  assert.deepEqual(
    parseManagedRigConfig({
      model: "3073",
      device: " /dev/ttyUSB0 ",
      baud: 115200,
      pttType: "rig",
    }),
    {
      ok: true,
      config: {
        model: 3073,
        device: "/dev/ttyUSB0",
        baud: 115200,
        pttType: "RIG",
      },
    },
  );
  // PTT defaults to CAT.
  assert.deepEqual(parseManagedRigConfig({ model: 1 }), {
    ok: true,
    config: { model: 1, pttType: "RIG" },
  });
  for (const bad of [
    null,
    { model: 0 },
    { model: 1.5 },
    { model: 1, pttType: "BOGUS" },
    { model: 1, baud: -9600 },
    { model: 1, device: "/dev/tty\nUSB0" },
    { model: 1, device: "x".repeat(300) },
  ]) {
    assert.equal(parseManagedRigConfig(bad).ok, false, JSON.stringify(bad));
  }
});

test("rigctld listens on localhost only, with the chosen model, port, speed and PTT", () => {
  assert.deepEqual(
    buildRigctldArgs(
      { model: 3073, device: "/dev/ttyUSB0", baud: 115200, pttType: "RIG" },
      45123,
    ),
    [
      "-m",
      "3073",
      "-T",
      "127.0.0.1",
      "-t",
      "45123",
      "-r",
      "/dev/ttyUSB0",
      "-s",
      "115200",
      "-P",
      "RIG",
    ],
  );
  assert.deepEqual(
    buildRigctldArgs(
      { model: 2031, device: "COM4", pttType: "RTS", pttDevice: "COM5" },
      4532,
    ),
    [
      "-m",
      "2031",
      "-T",
      "127.0.0.1",
      "-t",
      "4532",
      "-r",
      "COM4",
      "-P",
      "RTS",
      "-p",
      "COM5",
    ],
  );
});

test("picks the line naming the failure out of rigctld's trace output", () => {
  // Tail of real rigctld stderr for a serial port that does not exist.
  const recorded = [
    "rig_open: async_data_enable=0, async_data_supported=1",
    "serial_open: /dev/ttyUSB9",
    "serial_open(335): open failed#1 No such file or directory",
    "serial_open: Unable to open /dev/ttyUSB9 - No such file or directory",
    "port_open: serial_open(/dev/ttyUSB9) status=-6, err=No such file or directory",
    "rig.c(1204):rig_open returning2(-6) IO error",
    "",
    "IO error",
    " /dev/ttyUSB9 No such file or directory ",
    "",
    "Terminating application, caught signal 15",
  ];
  assert.equal(
    pickFailureLine(recorded),
    "serial_open: Unable to open /dev/ttyUSB9 - No such file or directory",
  );
  assert.equal(
    pickFailureLine([
      "Unknown rig num 99999, or initialization error.",
      "Please check with --list option.",
    ]),
    "Unknown rig num 99999, or initialization error.",
  );
  assert.equal(pickFailureLine(["rig_init: rig has VFO_A"]), undefined);
});

// ---------------------------------------------------------------------------
// Supervisor against the recorded-behaviour fake rigctld
// ---------------------------------------------------------------------------

function fakeSpawner(env: NodeJS.ProcessEnv = {}) {
  return (_file: string, args: string[]) =>
    spawn(process.execPath, [FAKE_RIGCTLD, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
      env: { ...process.env, ...env },
    });
}

function watch(managed: ManagedRigctld) {
  const states: ManagedRigctldStatus[] = [];
  managed.onStatus((s) => states.push(s));
  const until = (pred: (s: ManagedRigctldStatus) => boolean, ms = 5_000) =>
    new Promise<ManagedRigctldStatus>((resolve, reject) => {
      const current = managed.getStatus();
      if (pred(current)) return resolve(current);
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              `timed out; states: ${states.map((s) => s.state).join(" → ")}`,
            ),
          ),
        ms,
      );
      const off = managed.onStatus((s) => {
        if (pred(s)) {
          clearTimeout(timer);
          off();
          resolve(s);
        }
      });
    });
  return { states, until };
}

const FAST = {
  readyTimeoutMs: 1_500,
  readyPollMs: 50,
  healthIntervalMs: 100,
  backoffMs: [100, 200],
  probeTimeoutMs: 200,
};

function launches(log: string): string[][] {
  try {
    return readFileSync(log, "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

test("starts rigctld for the chosen radio, reports the port, and stops it", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rigctld-"));
  const log = path.join(dir, "launches.log");
  const managed = new ManagedRigctld(
    "rigctld",
    { spawn: fakeSpawner({ FAKE_RIGCTLD_LOG: log }) },
    FAST,
  );
  t.after(async () => {
    await managed.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { until } = watch(managed);
  const ready: number[] = [];
  managed.onReady((port) => ready.push(port));

  await managed.start({ model: 1, pttType: "RIG" });
  const running = await until((s) => s.state === "running");

  assert.ok(running.port && running.port > 0);
  assert.deepEqual(ready, [running.port]);
  assert.equal(
    await probeRigctld(running.port),
    true,
    "rigctld answers on the reported port",
  );
  const [args] = launches(log);
  assert.deepEqual(args.slice(0, 4), ["-m", "1", "-T", "127.0.0.1"]);

  await managed.stop();
  assert.equal(managed.getStatus().state, "stopped");
  assert.equal(
    await probeRigctld(running.port),
    false,
    "rigctld is gone after stop",
  );
});

test("an unknown model fails once with Hamlib's reason and is not retried", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rigctld-"));
  const log = path.join(dir, "launches.log");
  const managed = new ManagedRigctld(
    "rigctld",
    { spawn: fakeSpawner({ FAKE_RIGCTLD_LOG: log }) },
    FAST,
  );
  t.after(async () => {
    await managed.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { until } = watch(managed);

  await managed.start({ model: 99999, pttType: "RIG" });
  const failed = await until((s) => s.state === "failed");
  assert.equal(
    failed.reason,
    "Unknown rig num 99999, or initialization error.",
  );

  await new Promise((r) => setTimeout(r, 500));
  assert.equal(launches(log).length, 1);
  assert.equal(managed.getStatus().state, "failed");
});

test("a radio that does not answer is reported with the serial error, then retried", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rigctld-"));
  const log = path.join(dir, "launches.log");
  const managed = new ManagedRigctld(
    "rigctld",
    { spawn: fakeSpawner({ FAKE_RIGCTLD_LOG: log }) },
    { ...FAST, readyTimeoutMs: 300 },
  );
  t.after(async () => {
    await managed.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const { until } = watch(managed);

  await managed.start({
    model: 3073,
    device: "/dev/ttyUSB9",
    baud: 115200,
    pttType: "RIG",
  });
  const notAnswering = await until((s) => s.state === "radio-not-answering");
  assert.equal(
    notAnswering.reason,
    "serial_open: Unable to open /dev/ttyUSB9 - No such file or directory",
  );
  assert.equal(notAnswering.retryInMs, 100);

  await until((s) => s.state === "radio-not-answering" && s.restarts >= 1);
  assert.ok(launches(log).length >= 2, "rigctld was launched again");
});

test("rigctld that crashes is restarted and the rig comes back", async (t) => {
  const managed = new ManagedRigctld(
    "rigctld",
    { spawn: fakeSpawner({ FAKE_RIGCTLD_EXIT_AFTER_MS: "400" }) },
    FAST,
  );
  t.after(() => managed.stop());
  const { until } = watch(managed);
  const ready: number[] = [];
  managed.onReady((port) => ready.push(port));

  await managed.start({ model: 1, pttType: "RIG" });
  await until((s) => s.state === "running");
  const crashed = await until((s) => s.state === "radio-not-answering");
  assert.match(crashed.reason ?? "", /rigctld exited \(code 1\)/);
  await until((s) => s.state === "running" && s.restarts >= 1);
  assert.ok(
    ready.length >= 2,
    "onReady fires again so the rig controller reconnects",
  );
});

test("a radio that goes silent while running is noticed and rigctld relaunched", async (t) => {
  const managed = new ManagedRigctld(
    "rigctld",
    { spawn: fakeSpawner({ FAKE_RIGCTLD_SILENT_AFTER_MS: "300" }) },
    { ...FAST, readyTimeoutMs: 300 },
  );
  t.after(() => managed.stop());
  const { until } = watch(managed);

  await managed.start({ model: 1, pttType: "RIG" });
  await until((s) => s.state === "running");
  const silent = await until((s) => s.state === "radio-not-answering");
  assert.equal(silent.reason, "the radio stopped answering rigctld");
});

// ---------------------------------------------------------------------------
// Stored config
// ---------------------------------------------------------------------------

test("the chosen rig survives a bridge restart and invalid files are ignored", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rig-store-"));
  const file = path.join(dir, "nested", "managed-rig.json");
  try {
    assert.equal(await loadManagedRigConfig(file), null);
    const config = {
      model: 2031,
      device: "/dev/ttyUSB1",
      baud: 115200,
      pttType: "RIG" as const,
    };
    await saveManagedRigConfig(config, file);
    assert.deepEqual(await loadManagedRigConfig(file), config);

    writeFileSync(file, JSON.stringify({ model: "not-a-number" }));
    assert.equal(await loadManagedRigConfig(file), null);
    writeFileSync(file, "{ truncated");
    assert.equal(await loadManagedRigConfig(file), null);

    await clearManagedRigConfig(file);
    assert.equal(await loadManagedRigConfig(file), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Orphaned rigctld from a crashed bridge
// ---------------------------------------------------------------------------

test("ends only a rigctld left behind, never a recycled pid", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "managed-rig-orphan-"));
  const file = path.join(dir, "managed-rigctld.pid");
  try {
    const killed: number[] = [];
    const deps = (command: string | null) => ({
      commandOf: async () => command,
      kill: (pid: number) => void killed.push(pid),
    });

    assert.equal(
      await reapOrphanedRigctld(file, deps("/usr/bin/rigctld -m 3073")),
      null,
      "no pidfile",
    );

    await recordRigctldPid(4242, file);
    assert.equal(
      await reapOrphanedRigctld(
        file,
        deps("/usr/bin/rigctld -m 3073 -T 127.0.0.1 -t 40005"),
      ),
      4242,
    );
    assert.deepEqual(killed, [4242]);
    assert.equal(existsSync(file), false, "the pidfile is consumed");

    await recordRigctldPid(4243, file);
    assert.equal(
      await reapOrphanedRigctld(file, deps("/usr/lib/firefox/firefox")),
      null,
    );
    await recordRigctldPid(4244, file);
    assert.equal(
      await reapOrphanedRigctld(file, deps(null)),
      null,
      "already gone",
    );
    assert.deepEqual(killed, [4242], "nothing else was signalled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hamlib.ports answers no ports, not an error, when the machine cannot list them", async () => {
  // serialport lists ports through udevadm on Linux; a container or minimal
  // install without it fails the list (seen on the CI runner for #5153).
  const warnings: string[] = [];
  const service = new HamlibService({
    onRigReady: () => undefined,
    onRigStopped: () => undefined,
    broadcastState: () => undefined,
    log: (level, message) => {
      if (level === "warn") warnings.push(message);
    },
    listPorts: () =>
      Promise.reject(
        Object.assign(new Error("spawn udevadm ENOENT"), { code: "ENOENT" }),
      ),
  });
  assert.deepEqual(await service.handle("hamlib.ports", {}), {
    ok: true,
    payload: { ports: [] },
  });
  assert.deepEqual(warnings, ["Could not list serial ports"]);
});

test("a CAT scan leaves alone the port the bridge-run rigctld holds (#5280)", async (t) => {
  // The service finds Hamlib and stores its config the way the bridge does:
  // HAMLIB_BIN_DIR names a rigctld shim (the recorded-behaviour fake) and
  // BRIDGE_DATA_DIR keeps the stored config out of the home directory.
  const dir = mkdtempSync(path.join(os.tmpdir(), "hamlib-held-"));
  const binDir = path.join(dir, "bin");
  mkdirSync(binDir);
  writeFileSync(
    path.join(binDir, "rigctld"),
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_RIGCTLD}" "$@"\n`,
  );
  chmodSync(path.join(binDir, "rigctld"), 0o755);
  const saved = {
    HAMLIB_BIN_DIR: process.env.HAMLIB_BIN_DIR,
    BRIDGE_DATA_DIR: process.env.BRIDGE_DATA_DIR,
  };
  process.env.HAMLIB_BIN_DIR = binDir;
  process.env.BRIDGE_DATA_DIR = dir;

  const states: ManagedRigctldStatus[] = [];
  const service = new HamlibService({
    onRigReady: () => undefined,
    onRigStopped: () => undefined,
    broadcastState: (s) => states.push(s),
    log: () => undefined,
    listPorts: async () => [],
  });
  t.after(async () => {
    await service.shutdown();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  // An FT-991A (CP210x) driven by the bridge's rigctld, and an FTDI cable
  // with nothing running on it.
  const list = async () => [
    { path: "/dev/ttyUSB0", vendorId: "10c4", serialNumber: "A" },
    { path: "/dev/ttyUSB1", vendorId: "0403", serialNumber: "B" },
  ];
  const opened: string[] = [];
  const open: CatLinkOpener = async (port) => {
    opened.push(port);
    return null;
  };
  const scan = async () => {
    opened.length = 0;
    await scanForCatRadios(
      catScanSkipPorts({ icomRadios: [], hamlib: service }),
      open,
      list,
    );
    return [...new Set(opened)];
  };

  const started = await service.handle("hamlib.start", {
    model: 1035,
    device: "/dev/ttyUSB0",
    pttType: "RIG",
  });
  assert.equal(started.ok, true);
  for (let i = 0; i < 100 && states.at(-1)?.state !== "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(states.at(-1)?.state, "running");

  assert.deepEqual(
    await scan(),
    ["/dev/ttyUSB1"],
    "the probe opened the port rigctld is driving the radio on",
  );

  await service.handle("hamlib.stop", {});
  assert.deepEqual(
    await scan(),
    ["/dev/ttyUSB0", "/dev/ttyUSB1"],
    "a stopped rigctld no longer holds its port",
  );
});
