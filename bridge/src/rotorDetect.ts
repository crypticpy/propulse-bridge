/**
 * ProPulse Bridge — find the rotator controller without being told (#5015).
 *
 * Until now the rotor client ran only with `BRIDGE_ROTOR=1`. Probing blindly
 * is not safe: 4533 is also where WFView and some setups run a *rig* daemon,
 * and rigctld reads the rotor poll `p` as the start of a get_parm and waits.
 * So detection asks `\dump_caps` first and accepts the endpoint only when the
 * answer is a rotator's (it names a `Rot type:`). Nothing is polled, and
 * nothing moves, on an endpoint that has not identified itself as rotctld.
 *
 * Modes, from `BRIDGE_ROTOR`: "1" always on (the old opt-in, no identity
 * check), "0" off, unset auto (detect). The endpoint is ROTCTLD_HOST /
 * ROTCTLD_PORT, or the one an operator set at runtime (`rotor.configure`),
 * stored in $BRIDGE_DATA_DIR/rotor.json.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { resolveRotorConfig, type RotorConfig } from "./rotor.js";

type EnvSource = Record<string, string | undefined>;

export type RotorMode = "on" | "off" | "auto";

export function resolveRotorMode(env: EnvSource): RotorMode {
  if (env.BRIDGE_ROTOR === "1") return "on";
  if (env.BRIDGE_ROTOR === "0") return "off";
  return "auto";
}

export interface RotatorIdentity {
  /** "Hamlib Dummy", "Yaesu GS-232B" */
  model: string;
  /** Az, El or Az-El */
  rotType: string;
}

/**
 * Read a `\dump_caps` answer. Rotators print `Rot type:`; rigs never do (their
 * dump names `Rig type:`), which is what keeps a rig daemon on 4533 out.
 */
export function parseRotatorCaps(dump: string): RotatorIdentity | null {
  const field = (name: string): string | undefined => {
    const match = new RegExp(`^${name}:\\s*(.+?)\\s*$`, "m").exec(dump);
    return match?.[1];
  };
  const rotType = field("Rot type");
  if (!rotType) return null;
  const model = [field("Mfg name"), field("Model name")]
    .filter(Boolean)
    .join(" ");
  return { model: model || "Rotator", rotType };
}

/**
 * Ask an endpoint who it is. Resolves null for anything but a rotctld —
 * and never rejects: the rotor handlers run as floating promises, so a
 * rejection would kill the whole bridge child and time out every client
 * waiting on it (tip e298456, #5181). An endpoint that cannot even be
 * probed is simply not a rotator.
 */
export function identifyRotctld(
  host: string,
  port: number,
  timeoutMs = 2_000,
): Promise<RotatorIdentity | null> {
  return new Promise((resolve) => {
    let sock: Socket;
    try {
      sock = new Socket();
    } catch (err: unknown) {
      console.warn(
        `[rotorDetect] probe socket unavailable for ${host}:${String(port)}: ${err instanceof Error ? err.message : String(err)}`,
      );
      resolve(null);
      return;
    }
    let buffer = "";
    let settled = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(overall);
      if (idle) clearTimeout(idle);
      sock.destroy();
      resolve(parseRotatorCaps(buffer));
    };
    // The dump has no terminator; it is complete once the daemon goes quiet.
    const overall = setTimeout(done, timeoutMs);
    sock.setEncoding("utf-8");
    sock.on("connect", () => sock.write("\\dump_caps\n"));
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      if (idle) clearTimeout(idle);
      idle = setTimeout(done, 150);
    });
    sock.on("error", done);
    sock.on("close", done);
    try {
      sock.connect(port, host);
    } catch (err: unknown) {
      console.warn(
        `[rotorDetect] probe connect failed for ${host}:${String(port)}: ${err instanceof Error ? err.message : String(err)}`,
      );
      done();
    }
  });
}

// ----------------------------------------------------------------------------
// The endpoint an operator set at runtime
// ----------------------------------------------------------------------------

export function rotorEndpointFile(env: EnvSource = process.env): string {
  const dir = env.BRIDGE_DATA_DIR ?? path.join(os.homedir(), ".propulse");
  return path.join(dir, "rotor.json");
}

/** Validate an untrusted `rotor.configure` payload or stored file. */
export function parseRotorEndpoint(raw: unknown): RotorConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const p = raw as Record<string, unknown>;
  const host = typeof p.host === "string" ? p.host.trim() : "";
  const port = Number(p.port);
  // eslint-disable-next-line no-control-regex
  if (!host || host.length > 253 || /[\s\u0000-\u001f\u007f/]/.test(host))
    return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

/** The runtime endpoint if one is stored and valid, else the environment's. */
export async function loadRotorEndpoint(
  env: EnvSource = process.env,
  file = rotorEndpointFile(env),
): Promise<RotorConfig> {
  try {
    const stored = parseRotorEndpoint(
      JSON.parse(await readFile(file, "utf-8")),
    );
    if (stored) return stored;
  } catch {
    // No stored endpoint, or an unreadable one: fall back to the environment.
  }
  return resolveRotorConfig(env);
}

export async function saveRotorEndpoint(
  endpoint: RotorConfig,
  file = rotorEndpointFile(),
): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(
    tmp,
    `${JSON.stringify({ host: endpoint.host, port: endpoint.port }, null, 2)}\n`,
    "utf-8",
  );
  await rename(tmp, file);
}
