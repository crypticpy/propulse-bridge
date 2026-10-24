/**
 * A bridge that crashes (or is SIGKILLed) leaves its rigctld running, and that
 * rigctld keeps the radio's serial port open, so every later start would see
 * the radio "not answering". The bridge records its rigctld's pid beside the
 * stored config and, before launching another, ends the one it left behind.
 * The managed rotctld (#5063) does the same with its own pid file.
 *
 * Only a process whose command line still names the daemon is signalled, so
 * a recycled pid belonging to something else is never touched.
 */

import { execFile } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { managedRigFile } from "./store.js";

export function rigctldPidFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(managedRigFile(env)), "managed-rigctld.pid");
}

export function rotctldPidFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.dirname(managedRigFile(env)), "managed-rotctld.pid");
}

export async function recordDaemonPid(
  pid: number,
  file = rigctldPidFile(),
): Promise<void> {
  await writeFile(file, `${pid}\n`, "utf-8");
}

export async function clearDaemonPid(file = rigctldPidFile()): Promise<void> {
  await rm(file, { force: true });
}

/** The command line of a live process, or null when it is not running. */
export function processCommand(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    const [file, args] =
      process.platform === "win32"
        ? ["tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]]
        : ["ps", ["-p", String(pid), "-o", "command="]];
    execFile(
      file,
      args,
      { timeout: 5_000, windowsHide: true },
      (err, stdout) => {
        if (err) return resolve(null);
        const out = stdout.trim();
        // tasklist prints an INFO line rather than failing when nothing matches.
        if (!out || /^INFO:/i.test(out)) return resolve(null);
        resolve(out);
      },
    );
  });
}

export interface ReapDeps {
  commandOf: (pid: number) => Promise<string | null>;
  kill: (pid: number) => void;
}

const defaultDeps: ReapDeps = {
  commandOf: processCommand,
  kill: (pid) => process.kill(pid, "SIGTERM"),
};

/**
 * End a rigctld a previous bridge left running. Returns the pid that was
 * signalled, or null when there was nothing (or nothing of ours) to end.
 */
export function reapOrphanedRigctld(
  file = rigctldPidFile(),
  deps: ReapDeps = defaultDeps,
): Promise<number | null> {
  return reapOrphanedDaemon("rigctld", file, deps);
}

/** End the daemon `tool` whose pid a previous bridge left in `file`. */
export async function reapOrphanedDaemon(
  tool: "rigctld" | "rotctld",
  file: string,
  deps: ReapDeps = defaultDeps,
): Promise<number | null> {
  let pid: number;
  try {
    pid = Number((await readFile(file, "utf-8")).trim());
  } catch {
    return null;
  }
  await clearDaemonPid(file);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return null;
  const command = await deps.commandOf(pid);
  if (!command || !command.toLowerCase().includes(tool)) return null;
  try {
    deps.kill(pid);
    return pid;
  } catch {
    return null;
  }
}
