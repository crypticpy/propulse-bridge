/**
 * The managed rig the operator chose, kept across bridge restarts so a
 * headless bridge brings its radio back without the app.
 *
 * Storage: $BRIDGE_DATA_DIR/managed-rig.json (default ~/.propulse/), beside
 * the LAN settings blob (settingsSync.ts).
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseManagedRigConfig,
  type ManagedRigConfig,
} from "./managedRigctld.js";

export function managedRigFile(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.BRIDGE_DATA_DIR ?? path.join(os.homedir(), ".propulse");
  return path.join(dir, "managed-rig.json");
}

/** The stored config, or null when none is stored or it no longer validates. */
export async function loadManagedRigConfig(
  file = managedRigFile(),
): Promise<ManagedRigConfig | null> {
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = parseManagedRigConfig(JSON.parse(text));
    return parsed.ok ? parsed.config : null;
  } catch {
    return null;
  }
}

export async function saveManagedRigConfig(
  config: ManagedRigConfig,
  file = managedRigFile(),
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
  await rename(tmp, file);
}

export async function clearManagedRigConfig(
  file = managedRigFile(),
): Promise<void> {
  await rm(file, { force: true });
}
