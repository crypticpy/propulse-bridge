/**
 * Managed rotctld (#5063): the bridge runs Hamlib's rotator daemon for the
 * rotator controller the operator picked, the way #5011 runs rigctld for the
 * radio. The supervision (free local port, readiness, health, backoff) is
 * ManagedHamlibDaemon's; this file holds what is rotator-specific.
 *
 * rotctld exits when its serial port will not open (rigctld keeps
 * listening), and with status 2, the same status as an unknown model
 * (Hamlib 4.6.5). That exit is retried with backoff, since the controller
 * may just be unplugged; its stderr line is the reason the operator sees.
 */

import {
  cleanText,
  ManagedHamlibDaemon,
  probeHamlibDaemon,
  type ManagedDaemonSpec,
  type ManagedDaemonStatus,
  type ManagedRigctldDeps,
  type ManagedRigctldOptions,
} from "./managedRigctld.js";

export interface ManagedRotatorConfig {
  /** Hamlib rotator model number (`rotctl -l`) */
  model: number;
  /** Serial device, or host:port for network backends */
  device?: string;
  /** Serial speed */
  baud?: number;
}

export type ManagedRotctldStatus = ManagedDaemonStatus<ManagedRotatorConfig>;

const MODEL_MAX = 999_999;
const BAUD_MAX = 4_000_000;

/** Validate an untrusted config (from a client or the stored file). */
export function parseManagedRotatorConfig(
  raw: unknown,
): { ok: true; config: ManagedRotatorConfig } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "config must be an object" };
  }
  const p = raw as Record<string, unknown>;
  const model = Number(p.model);
  if (!Number.isInteger(model) || model < 1 || model > MODEL_MAX) {
    return {
      ok: false,
      error: `invalid Hamlib rotator model ${JSON.stringify(p.model)}`,
    };
  }
  const config: ManagedRotatorConfig = { model };
  if (p.device !== undefined && p.device !== null && p.device !== "") {
    const device = cleanText(p.device);
    if (!device) return { ok: false, error: "invalid device" };
    config.device = device;
  }
  if (p.baud !== undefined && p.baud !== null && p.baud !== "") {
    const baud = Number(p.baud);
    if (!Number.isInteger(baud) || baud < 50 || baud > BAUD_MAX) {
      return { ok: false, error: `invalid baud ${JSON.stringify(p.baud)}` };
    }
    config.baud = baud;
  }
  return { ok: true, config };
}

/** rotctld arguments for a config, listening on 127.0.0.1:<port> only. */
export function buildRotctldArgs(
  config: ManagedRotatorConfig,
  port: number,
): string[] {
  const args = [
    "-m",
    String(config.model),
    "-T",
    "127.0.0.1",
    "-t",
    String(port),
  ];
  if (config.device) args.push("-r", config.device);
  if (config.baud) args.push("-s", String(config.baud));
  return args;
}

/** Ask rotctld for its position; true when it answers with an azimuth. */
export function probeRotctld(
  port: number,
  timeoutMs = 2_000,
): Promise<boolean> {
  return probeHamlibDaemon(port, "p", /^-?\d+(\.\d+)?$/, timeoutMs);
}

/**
 * Exit status 2 with "Unable to open <device>" is a port that is not there
 * (yet); any other status-2 exit is a refused configuration.
 */
export function rotctldRejectsConfig(
  code: number | null,
  stderrLines: readonly string[],
): boolean {
  return (
    code === 2 && !stderrLines.some((line) => /unable to open/i.test(line))
  );
}

export const ROTCTLD_SPEC: ManagedDaemonSpec<ManagedRotatorConfig> = {
  tool: "rotctld",
  device: "rotator",
  buildArgs: buildRotctldArgs,
  probe: probeRotctld,
  rejectsConfig: rotctldRejectsConfig,
};

export class ManagedRotctld extends ManagedHamlibDaemon<ManagedRotatorConfig> {
  constructor(
    binary: string,
    deps: Partial<ManagedRigctldDeps> = {},
    options: ManagedRigctldOptions = {},
  ) {
    super(ROTCTLD_SPEC, binary, deps, options);
  }
}
