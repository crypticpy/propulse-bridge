import assert from "node:assert/strict";
import test from "node:test";
import { scanForCatRadios, type CatPortInfo } from "./catProbe.js";
import type { LocateDeps } from "./hamlib/binary.js";
import { locateFfmpeg, portKey, samePort } from "./toolPath.js";

/** Installed files and environment of a computer that is not this one. */
function computer(
  platform: NodeJS.Platform,
  files: string[],
  env: NodeJS.ProcessEnv,
): LocateDeps {
  const set = new Set(files);
  return { platform, env, isExecutable: (f) => set.has(f), listDir: () => [] };
}

test("ffmpeg on PATH is used first", () => {
  const deps = computer("linux", ["/opt/ff/ffmpeg", "/usr/bin/ffmpeg"], {
    PATH: "/opt/ff:/usr/bin",
  });
  assert.equal(locateFfmpeg(deps), "/opt/ff/ffmpeg");
});

test("macOS: Homebrew's ffmpeg is found when PATH lacks it (a login item or launchd)", () => {
  const deps = computer("darwin", ["/opt/homebrew/bin/ffmpeg"], {
    PATH: "/usr/bin:/bin",
  });
  assert.equal(locateFfmpeg(deps), "/opt/homebrew/bin/ffmpeg");
});

test("Windows: winget's ffmpeg link is found when PATH lacks it", () => {
  const deps = computer(
    "win32",
    ["C:\\Users\\op\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffmpeg.exe"],
    { Path: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local" },
  );
  assert.equal(
    locateFfmpeg(deps),
    "C:\\Users\\op\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffmpeg.exe",
  );
});

test("FFMPEG_PATH wins, and nothing found is null", () => {
  const deps = computer("linux", ["/srv/ffmpeg", "/usr/bin/ffmpeg"], {
    PATH: "/usr/bin",
    FFMPEG_PATH: "/srv/ffmpeg",
  });
  assert.equal(locateFfmpeg(deps), "/srv/ffmpeg");
  assert.equal(locateFfmpeg(computer("linux", [], { PATH: "/usr/bin" })), null);
});

test("Windows port names compare as Windows does; other paths stay as they are", () => {
  assert.equal(portKey("com3"), "COM3");
  assert.equal(portKey("\\\\.\\COM10"), "COM10");
  assert.ok(samePort("com3", "COM3"));
  assert.ok(samePort("\\\\.\\COM3", "COM3"));
  assert.ok(!samePort("COM3", "COM30"));
  assert.equal(portKey("/dev/ttyUSB0"), "/dev/ttyUSB0");
  assert.ok(!samePort("/dev/ttyusb0", "/dev/ttyUSB0"));
});

test("the CAT scan leaves rigctld's COM port alone however its name was spelled", async () => {
  const opened: string[] = [];
  const ports: CatPortInfo[] = [
    { path: "COM3", vendorId: "10C4", serialNumber: "A1" },
  ];
  await scanForCatRadios(
    ["com3"],
    async (path) => {
      opened.push(path);
      return null;
    },
    async () => ports,
  );
  assert.deepEqual(opened, []);
});

test("Windows: an ffmpeg.exe in a folder at the drive root is not run", () => {
  // Any signed-in Windows user may create C:\ffmpeg, so another account on a
  // shared station PC could plant a program there for the bridge to run.
  // Only PATH, FFMPEG_PATH, the operator's own winget links and Program
  // Files (writable by administrators only) are trusted.
  const deps = computer("win32", ["C:\\ffmpeg\\bin\\ffmpeg.exe"], {
    Path: "C:\\Windows",
    SystemDrive: "C:",
    ProgramFiles: "C:\\Program Files",
    LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local",
  });
  assert.equal(locateFfmpeg(deps), null);
  const programFiles = computer("win32", ["C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe"], {
    Path: "C:\\Windows",
    ProgramFiles: "C:\\Program Files",
  });
  assert.equal(locateFfmpeg(programFiles), "C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe");
});
