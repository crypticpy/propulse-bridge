/**
 * Finding the bridge's helper programs and naming serial ports the same way
 * on every OS (#5433).
 *
 * ffmpeg (radio audio) was spawned by bare name, so it was found only on
 * PATH. Neither Windows nor macOS ships it, and a bridge started as a login
 * item or service on macOS has no /opt/homebrew/bin on PATH. It is now
 * looked for the way Hamlib's tools are (hamlib/binary.ts): an override, PATH,
 * then where the installers put it, in folders only the operator or an
 * administrator can write.
 */

import path from "node:path";
import { defaultDeps, type LocateDeps } from "./hamlib/binary.js";

function ffmpegDirs(deps: LocateDeps): string[] {
  if (deps.platform === "win32") {
    const dirs: string[] = [];
    const { ProgramFiles, LOCALAPPDATA } = deps.env;
    // winget's ffmpeg package links the executable here.
    if (LOCALAPPDATA) {
      dirs.push(path.win32.join(LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
    }
    if (ProgramFiles) dirs.push(path.win32.join(ProgramFiles, "ffmpeg", "bin"));
    // Not C:\ffmpeg\bin: any signed-in user may create a folder at the drive
    // root, so another account could plant a program there. An ffmpeg
    // unpacked there is found once its bin folder is on PATH or FFMPEG_PATH
    // names it.
    return dirs;
  }
  if (deps.platform === "darwin") {
    return ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];
  }
  return ["/usr/bin", "/usr/local/bin", "/snap/bin"];
}

/** The ffmpeg to run: FFMPEG_PATH, then PATH, then the install folders. */
export function locateFfmpeg(deps: LocateDeps = defaultDeps): string | null {
  const override = deps.env.FFMPEG_PATH?.trim();
  if (override && deps.isExecutable(override)) return override;
  const join = deps.platform === "win32" ? path.win32.join : path.posix.join;
  const exe = deps.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const pathSep = deps.platform === "win32" ? ";" : ":";
  const dirs = [
    ...(deps.env.PATH ?? deps.env.Path ?? "").split(pathSep),
    ...ffmpegDirs(deps),
  ].filter((dir) => dir.trim() !== "");
  for (const dir of dirs) {
    const candidate = join(dir, exe);
    if (deps.isExecutable(candidate)) return candidate;
  }
  return null;
}

let cachedFfmpeg: string | null | undefined;

/** locateFfmpeg once per process; "ffmpeg" when nothing is found, so the
 * spawn error names the program the operator has to install. */
export function ffmpegCommand(): string {
  if (cachedFfmpeg === undefined) cachedFfmpeg = locateFfmpeg();
  return cachedFfmpeg ?? "ffmpeg";
}

/**
 * One spelling per serial port, for comparing paths from different sources
 * (a stored setting, serialport's list, rigctld's argument). Windows names
 * ports case-insensitively and accepts the `\\.\` device prefix, so
 * `com3`, `COM3` and `\\.\COM3` are one port. Other paths are returned
 * unchanged: Linux and macOS device paths are case-sensitive.
 */
export function portKey(port: string): string {
  const com = /^(?:\\\\\.\\)?(com\d+)$/i.exec(port.trim());
  return com ? com[1].toUpperCase() : port;
}

export function samePort(a: string, b: string): boolean {
  return portKey(a) === portKey(b);
}
