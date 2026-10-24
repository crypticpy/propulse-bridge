/**
 * The managed rig (and rotator, #5063) the operator chose, kept across bridge
 * restarts so a headless bridge brings them back without the app.
 *
 * Storage: $BRIDGE_DATA_DIR/managed-rig.json and managed-rotator.json
 * (default ~/.propulse/), beside the LAN settings blob (settingsSync.ts).
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseManagedRigConfig,
  type ManagedRigConfig,
} from "./managedRigctld.js";
import {
  parseManagedRotatorConfig,
  type ManagedRotatorConfig,
} from "./managedRotctld.js";

export function managedRigFile(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.BRIDGE_DATA_DIR ?? path.join(os.homedir(), ".propulse");
  return path.join(dir, "managed-rig.json");
}

export function managedRotatorFile(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(path.dirname(managedRigFile(env)), "managed-rotator.json");
}

/** The stored config, or null when none is stored or it no longer validates. */
export function loadManagedRigConfig(
  file = managedRigFile(),
): Promise<ManagedRigConfig | null> {
  return loadConfig(file, parseManagedRigConfig);
}

export function loadManagedRotatorConfig(
  file = managedRotatorFile(),
): Promise<ManagedRotatorConfig | null> {
  return loadConfig(file, parseManagedRotatorConfig);
}

async function loadConfig<C>(
  file: string,
  parse: (raw: unknown) => { ok: true; config: C } | { ok: false },
): Promise<C | null> {
  let text: string;
  try {
    text = await readFile(file, "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = parse(JSON.parse(text));
    return parsed.ok ? parsed.config : null;
  } catch {
    return null;
  }
}

export function saveManagedRigConfig(
  config: ManagedRigConfig,
  file = managedRigFile(),
): Promise<void> {
  return saveConfig(config, file);
}

export function saveManagedRotatorConfig(
  config: ManagedRotatorConfig,
  file = managedRotatorFile(),
): Promise<void> {
  return saveConfig(config, file);
}

async function saveConfig(config: object, file: string): Promise<void> {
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

export async function clearManagedRotatorConfig(
  file = managedRotatorFile(),
): Promise<void> {
  await rm(file, { force: true });
}
