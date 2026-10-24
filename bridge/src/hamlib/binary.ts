/**
 * Locate the Hamlib command-line tools (`rigctld`, `rigctl`, `rotctld`,
 * `rotctl`) on this machine.
 *
 * Order: an explicit path (HAMLIB_BIN_DIR or the caller's override), then
 * PATH, then the places the platform installers put them. Nothing here
 * installs Hamlib; when it is missing the bridge reports that with the
 * platform's install hint.
 */

import { execFile } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import path from "node:path";

export type HamlibTool = "rigctld" | "rigctl" | "rotctld" | "rotctl";

export interface HamlibInstall {
  /** Absolute path to each tool that was found */
  tools: Partial<Record<HamlibTool, string>>;
  /** First line of `rigctld --version`, e.g. "rigctld Hamlib 4.6.5 …" */
  version?: string;
}

export interface LocateDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isExecutable: (file: string) => boolean;
  listDir: (dir: string) => string[];
}

export const defaultDeps: LocateDeps = {
  platform: process.platform,
  env: process.env,
  isExecutable: (file) => {
    try {
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
  listDir: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
};

/** Directories the Hamlib installers and package managers use, per platform. */
function platformDirs(deps: LocateDeps): string[] {
  if (deps.platform === "win32") {
    // The official Windows build unpacks to "C:\Program Files\hamlib-w64-<ver>\bin".
    const roots = [deps.env.ProgramFiles, deps.env["ProgramFiles(x86)"]].filter(
      (root): root is string => Boolean(root),
    );
    const dirs: string[] = [];
    for (const root of roots) {
      const versions = deps
        .listDir(root)
        .filter((name) => /^hamlib/i.test(name))
        // Newest first by number: hamlib-w64-4.10.0 before hamlib-w64-4.6.5.
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const name of versions)
        dirs.push(path.win32.join(root, name, "bin"));
    }
    return dirs;
  }
  if (deps.platform === "darwin") {
    return ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin"];
  }
  return ["/usr/bin", "/usr/local/bin", "/snap/bin"];
}

function exeName(tool: HamlibTool, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${tool}.exe` : tool;
}

/** Find each Hamlib tool. Missing tools are simply absent from the result. */
export function locateHamlibTools(
  overrideDir?: string,
  deps: LocateDeps = defaultDeps,
): Partial<Record<HamlibTool, string>> {
  const join = deps.platform === "win32" ? path.win32.join : path.posix.join;
  const pathSep = deps.platform === "win32" ? ";" : ":";
  const searchDirs = [
    overrideDir,
    deps.env.HAMLIB_BIN_DIR,
    ...(deps.env.PATH ?? deps.env.Path ?? "").split(pathSep),
    ...platformDirs(deps),
  ].filter((dir): dir is string => Boolean(dir && dir.trim()));

  const found: Partial<Record<HamlibTool, string>> = {};
  for (const tool of ["rigctld", "rigctl", "rotctld", "rotctl"] as const) {
    for (const dir of searchDirs) {
      const candidate = join(dir, exeName(tool, deps.platform));
      if (deps.isExecutable(candidate)) {
        found[tool] = candidate;
        break;
      }
    }
  }
  return found;
}

/** How to get Hamlib on this platform, for the "not installed" state. */
export function hamlibInstallHint(platform: NodeJS.Platform): string {
  switch (platform) {
    case "darwin":
      return "brew install hamlib";
    case "win32":
      return "Install Hamlib for Windows from https://github.com/Hamlib/Hamlib/releases, or set HAMLIB_BIN_DIR to the folder holding rigctld.exe";
    default:
      return "sudo apt install libhamlib-utils (or your distribution's hamlib package)";
  }
}

/** Run a tool with a short timeout and return its stdout. */
export function runTool(
  file: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
}

/** Locate the tools and read the rigctld version. */
export async function detectHamlib(
  overrideDir?: string,
): Promise<HamlibInstall> {
  const tools = locateHamlibTools(overrideDir);
  if (!tools.rigctld) return { tools };
  try {
    const out = await runTool(tools.rigctld, ["--version"], 5_000);
    const version = out.split(/\r?\n/)[0]?.trim();
    return { tools, ...(version ? { version } : {}) };
  } catch {
    return { tools };
  }
}
