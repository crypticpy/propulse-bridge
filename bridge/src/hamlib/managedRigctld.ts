/**
 * Managed Hamlib daemons: the bridge starts Hamlib's rig daemon (rigctld) for
 * the radio the operator picked, or its rotator daemon (rotctld, #5063) for
 * the rotator controller, keeps it healthy, and stops it on shutdown.
 *
 * rigctld does not exit when the radio cannot be reached. With a serial port
 * that will not open it keeps listening and never answers; a second rigctld
 * on a port already in use binds anyway. So readiness is "answered `f` with a
 * frequency" (rotctld: `p` with a position), never "process is up", and the
 * listening port is chosen by the bridge on 127.0.0.1 (both daemons listen on
 * every interface by default). rotctld, unlike rigctld, exits when its serial
 * port will not open; that exit is retried the same way.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer, Socket } from "node:net";

/** Hamlib `-P` values (rigctld --help, Hamlib 4.6). */
export const PTT_TYPES = [
  "RIG",
  "RIGMICDATA",
  "DTR",
  "RTS",
  "PARALLEL",
  "CM108",
  "GPIO",
  "GPION",
  "NONE",
] as const;
export type PttType = (typeof PTT_TYPES)[number];

export interface ManagedRigConfig {
  /** Hamlib model number (`rigctl -l`) */
  model: number;
  /** Serial device, or host:port for network backends */
  device?: string;
  /** Serial speed */
  baud?: number;
  /** How rigctld keys the transmitter */
  pttType: PttType;
  /** Separate PTT device (DTR/RTS on a second port, CM108 hidraw, …) */
  pttDevice?: string;
}

/** "radio-not-answering" also covers a rotator that is not answering. */
export type ManagedRigctldState =
  "stopped" | "starting" | "running" | "radio-not-answering" | "failed";

export interface ManagedDaemonStatus<C> {
  state: ManagedRigctldState;
  config?: C;
  /** TCP port the daemon listens on (127.0.0.1) while starting or running */
  port?: number;
  pid?: number;
  /** Why the radio is not answering, or why the start failed */
  reason?: string;
  /** Delay before the next automatic retry */
  retryInMs?: number;
  /** Launches after the first, since the last start() */
  restarts: number;
}

export type ManagedRigctldStatus = ManagedDaemonStatus<ManagedRigConfig>;

const DEVICE_MAX = 256;
const MODEL_MAX = 999_999;
const BAUD_MAX = 4_000_000;

export function cleanText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > DEVICE_MAX) return undefined;
  // Arguments go to execve directly (no shell), but a control character in a
  // device path is never legitimate.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  return trimmed;
}

/** Validate an untrusted config (from a client or the stored file). */
export function parseManagedRigConfig(
  raw: unknown,
): { ok: true; config: ManagedRigConfig } | { ok: false; error: string } {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: "config must be an object" };
  }
  const p = raw as Record<string, unknown>;
  const model = Number(p.model);
  if (!Number.isInteger(model) || model < 1 || model > MODEL_MAX) {
    return {
      ok: false,
      error: `invalid Hamlib model ${JSON.stringify(p.model)}`,
    };
  }
  const pttRaw =
    typeof p.pttType === "string" ? p.pttType.toUpperCase() : "RIG";
  if (!(PTT_TYPES as readonly string[]).includes(pttRaw)) {
    return {
      ok: false,
      error: `invalid PTT type ${JSON.stringify(p.pttType)}`,
    };
  }
  const config: ManagedRigConfig = { model, pttType: pttRaw as PttType };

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
  if (p.pttDevice !== undefined && p.pttDevice !== null && p.pttDevice !== "") {
    const pttDevice = cleanText(p.pttDevice);
    if (!pttDevice) return { ok: false, error: "invalid PTT device" };
    config.pttDevice = pttDevice;
  }
  return { ok: true, config };
}

/** rigctld arguments for a config, listening on 127.0.0.1:<port> only. */
export function buildRigctldArgs(
  config: ManagedRigConfig,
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
  args.push("-P", config.pttType);
  if (config.pttDevice) args.push("-p", config.pttDevice);
  return args;
}

/**
 * The line of rigctld's stderr worth showing an operator. Hamlib prints a lot
 * of trace output; the useful line names the failure.
 */
export function pickFailureLine(lines: readonly string[]): string | undefined {
  // Most specific first: "Unable to open <dev> - <why>" says what and why.
  const patterns = [
    /unable to open/i,
    /permission denied|resource busy|unknown rig/i,
    /no such file|timed? ?out|error/i,
  ];
  for (const pattern of patterns) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || /^Terminating application/.test(line)) continue;
      if (pattern.test(line)) return line;
    }
  }
  return undefined;
}

/** Ask rigctld for the frequency; true when it answers with a number. */
export function probeRigctld(
  port: number,
  timeoutMs = 2_000,
): Promise<boolean> {
  return probeHamlibDaemon(port, "f", /^\d+$/, timeoutMs);
}

/**
 * Send one command to a Hamlib daemon on 127.0.0.1; true when the first line
 * of the answer matches `answer`.
 */
export function probeHamlibDaemon(
  port: number,
  command: string,
  answer: RegExp,
  timeoutMs = 2_000,
): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new Socket();
    let buffer = "";
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.setEncoding("utf-8");
    sock.on("connect", () => sock.write(`${command}\n`));
    sock.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl >= 0) done(answer.test(buffer.slice(0, nl).trim()));
    });
    sock.on("error", () => done(false));
    sock.on("close", () => done(false));
    sock.connect(port, "127.0.0.1");
  });
}

/** A TCP port free on 127.0.0.1 at the moment of asking. */
export function pickFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("no port"))));
    });
  });
}

/** What differs between the daemons the bridge manages. */
export interface ManagedDaemonSpec<C> {
  /** "rigctld", "rotctld": in status reasons */
  tool: string;
  /** "radio", "rotator": in status reasons */
  device: string;
  buildArgs: (config: C, port: number) => string[];
  probe: (port: number, timeoutMs: number) => Promise<boolean>;
  /**
   * True when an exit means the daemon refused its arguments (unknown model,
   * bad option), which retrying cannot fix. Default: exit status 2.
   */
  rejectsConfig?: (
    code: number | null,
    stderrLines: readonly string[],
  ) => boolean;
}

export const RIGCTLD_SPEC: ManagedDaemonSpec<ManagedRigConfig> = {
  tool: "rigctld",
  device: "radio",
  buildArgs: buildRigctldArgs,
  probe: probeRigctld,
};

export interface ManagedRigctldDeps {
  spawn: (file: string, args: string[]) => ChildProcess;
  probe: (port: number) => Promise<boolean>;
  pickPort: () => Promise<number>;
}

export interface ManagedRigctldOptions {
  /** How long a fresh rigctld has to answer before it counts as not answering */
  readyTimeoutMs?: number;
  /** Interval between readiness probes while starting */
  readyPollMs?: number;
  /** Interval between health probes while running */
  healthIntervalMs?: number;
  /** Retry delays; the last one repeats */
  backoffMs?: number[];
  /** Running this long resets the backoff */
  stableAfterMs?: number;
  /** How long one `f` probe waits for an answer */
  probeTimeoutMs?: number;
}

const DEFAULTS: Required<ManagedRigctldOptions> = {
  readyTimeoutMs: 8_000,
  readyPollMs: 250,
  healthIntervalMs: 5_000,
  backoffMs: [1_000, 2_000, 5_000, 10_000, 30_000],
  stableAfterMs: 60_000,
  probeTimeoutMs: 2_000,
};

const STDERR_LINES_KEPT = 40;

type StatusHandler<C> = (status: ManagedDaemonStatus<C>) => void;
type ReadyHandler = (port: number) => void;

export class ManagedHamlibDaemon<C extends object> {
  private readonly spec: ManagedDaemonSpec<C>;
  private readonly binary: string;
  private readonly deps: ManagedRigctldDeps;
  private readonly opts: Required<ManagedRigctldOptions>;
  private status: ManagedDaemonStatus<C> = { state: "stopped", restarts: 0 };
  private child: ChildProcess | null = null;
  private stderrLines: string[] = [];
  private generation = 0;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private healthFailures = 0;
  private readonly statusHandlers = new Set<StatusHandler<C>>();
  private readonly readyHandlers = new Set<ReadyHandler>();

  constructor(
    spec: ManagedDaemonSpec<C>,
    binary: string,
    deps: Partial<ManagedRigctldDeps> = {},
    options: ManagedRigctldOptions = {},
  ) {
    this.spec = spec;
    this.binary = binary;
    this.opts = { ...DEFAULTS, ...options };
    this.deps = {
      spawn: (file, args) =>
        spawn(file, args, {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        }),
      probe: (port) => spec.probe(port, this.opts.probeTimeoutMs),
      pickPort: pickFreePort,
      ...deps,
    };
  }

  getStatus(): ManagedDaemonStatus<C> {
    return {
      ...this.status,
      ...(this.status.config ? { config: { ...this.status.config } } : {}),
    };
  }

  onStatus(handler: StatusHandler<C>): () => void {
    this.statusHandlers.add(handler);
    return () => this.statusHandlers.delete(handler);
  }

  /** Called each time the daemon becomes ready, with the port to connect to. */
  onReady(handler: ReadyHandler): () => void {
    this.readyHandlers.add(handler);
    return () => this.readyHandlers.delete(handler);
  }

  /** Start (or restart with a new config). Resolves once the first launch is under way. */
  async start(config: C): Promise<void> {
    await this.stop();
    this.generation += 1;
    this.attempt = 0;
    this.setStatus({ state: "starting", config, restarts: 0 });
    await this.launch(this.generation);
  }

  /** Stop the daemon and any pending retry. Resolves when the process has exited. */
  async stop(): Promise<void> {
    this.generation += 1;
    this.clearTimers();
    const child = this.child;
    this.child = null;
    if (child) await terminate(child);
    if (this.status.state !== "stopped") {
      this.setStatus({ state: "stopped", restarts: 0 });
    }
  }

  private async launch(generation: number): Promise<void> {
    const config = this.status.config;
    if (!config || generation !== this.generation) return;

    let port: number;
    try {
      port = await this.deps.pickPort();
    } catch (err) {
      this.scheduleRetry(generation, `no free local port: ${errText(err)}`);
      return;
    }
    if (generation !== this.generation) return;

    this.stderrLines = [];
    this.healthFailures = 0;
    let child: ChildProcess;
    try {
      child = this.deps.spawn(this.binary, this.spec.buildArgs(config, port));
    } catch (err) {
      this.setStatus({
        ...this.status,
        state: "failed",
        reason: `could not start ${this.spec.tool}: ${errText(err)}`,
        port: undefined,
        pid: undefined,
      });
      return;
    }
    this.child = child;
    this.setStatus({
      state: "starting",
      config,
      port,
      pid: child.pid,
      restarts: this.status.restarts,
    });

    child.stderr?.setEncoding("utf-8");
    let partial = "";
    child.stderr?.on("data", (chunk: string) => {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop() ?? "";
      this.stderrLines.push(...lines);
      if (this.stderrLines.length > STDERR_LINES_KEPT) {
        this.stderrLines.splice(0, this.stderrLines.length - STDERR_LINES_KEPT);
      }
    });

    child.on("error", (err) => {
      if (this.child !== child || generation !== this.generation) return;
      this.child = null;
      this.setStatus({
        ...this.status,
        state: "failed",
        reason: `could not start ${this.spec.tool}: ${err.message}`,
        port: undefined,
        pid: undefined,
      });
    });

    // "close", not "exit": exit can fire before stderr is read to the end,
    // and the last lines say why it stopped.
    child.on("close", (code, signal) => {
      if (partial) this.stderrLines.push(partial);
      if (this.child !== child || generation !== this.generation) return;
      this.child = null;
      this.clearTimers();
      const line = pickFailureLine(this.stderrLines);
      // Exit status 2 is the daemon refusing its arguments (unknown model,
      // bad option). Retrying the same arguments cannot help.
      const rejected = this.spec.rejectsConfig
        ? this.spec.rejectsConfig(code, this.stderrLines)
        : code === 2;
      if (rejected) {
        this.setStatus({
          ...this.status,
          state: "failed",
          reason: line ?? `${this.spec.tool} rejected the configuration`,
          port: undefined,
          pid: undefined,
          retryInMs: undefined,
        });
        return;
      }
      const how = signal ? `signal ${signal}` : `code ${code}`;
      this.scheduleRetry(
        generation,
        line
          ? `${this.spec.tool} exited (${how}): ${line}`
          : `${this.spec.tool} exited (${how})`,
      );
    });

    await this.waitReady(generation, child, port);
  }

  private async waitReady(
    generation: number,
    child: ChildProcess,
    port: number,
  ): Promise<void> {
    const deadline = Date.now() + this.opts.readyTimeoutMs;
    while (generation === this.generation && this.child === child) {
      if (await this.deps.probe(port)) {
        if (generation !== this.generation || this.child !== child) return;
        this.onRunning(generation, port, child);
        return;
      }
      if (Date.now() >= deadline) break;
      await delay(this.opts.readyPollMs);
    }
    if (generation !== this.generation || this.child !== child) return;
    this.child = null;
    await terminate(child);
    const line = pickFailureLine(this.stderrLines);
    this.scheduleRetry(
      generation,
      line ?? `The ${this.spec.device} did not answer ${this.spec.tool}`,
    );
  }

  private onRunning(
    generation: number,
    port: number,
    child: ChildProcess,
  ): void {
    this.setStatus({
      state: "running",
      config: this.status.config,
      port,
      pid: child.pid,
      restarts: this.status.restarts,
    });
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (generation === this.generation) this.attempt = 0;
    }, this.opts.stableAfterMs);
    this.scheduleHealth(generation, port, child);
    for (const handler of this.readyHandlers) handler(port);
  }

  private scheduleHealth(
    generation: number,
    port: number,
    child: ChildProcess,
  ): void {
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (generation !== this.generation || this.child !== child) return;
      const ok = await this.deps.probe(port);
      if (generation !== this.generation || this.child !== child) return;
      this.healthFailures = ok ? 0 : this.healthFailures + 1;
      if (this.healthFailures < 2) {
        this.scheduleHealth(generation, port, child);
        return;
      }
      // The radio stopped answering (power, cable, USB re-enumeration).
      // A fresh daemon reopens the port.
      this.child = null;
      this.clearStableTimer();
      await terminate(child);
      const line = pickFailureLine(this.stderrLines);
      this.scheduleRetry(
        generation,
        line ?? `the ${this.spec.device} stopped answering ${this.spec.tool}`,
      );
    }, this.opts.healthIntervalMs);
  }

  private scheduleRetry(generation: number, reason: string): void {
    if (generation !== this.generation) return;
    const { backoffMs } = this.opts;
    const wait = backoffMs[Math.min(this.attempt, backoffMs.length - 1)];
    this.attempt += 1;
    this.setStatus({
      state: "radio-not-answering",
      config: this.status.config,
      reason,
      retryInMs: wait,
      restarts: this.status.restarts,
    });
    this.clearTimers();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (generation !== this.generation) return;
      this.status = { ...this.status, restarts: this.status.restarts + 1 };
      void this.launch(generation);
    }, wait);
  }

  private clearStableTimer(): void {
    if (this.stableTimer) {
      clearTimeout(this.stableTimer);
      this.stableTimer = null;
    }
  }

  private clearTimers(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.clearStableTimer();
  }

  private setStatus(next: ManagedDaemonStatus<C>): void {
    const clean: ManagedDaemonStatus<C> = {
      state: next.state,
      restarts: next.restarts,
    };
    if (next.config) clean.config = next.config;
    if (next.port !== undefined) clean.port = next.port;
    if (next.pid !== undefined) clean.pid = next.pid;
    if (next.reason !== undefined) clean.reason = next.reason;
    if (next.retryInMs !== undefined) clean.retryInMs = next.retryInMs;
    this.status = clean;
    const snapshot = this.getStatus();
    for (const handler of this.statusHandlers) handler(snapshot);
  }
}

/** The managed rigctld (#5011). */
export class ManagedRigctld extends ManagedHamlibDaemon<ManagedRigConfig> {
  constructor(
    binary: string,
    deps: Partial<ManagedRigctldDeps> = {},
    options: ManagedRigctldOptions = {},
  ) {
    super(RIGCTLD_SPEC, binary, deps, options);
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** SIGTERM, then SIGKILL after 2 s. Resolves when the process has exited. */
function terminate(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise((resolve) => {
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000);
    child.once("exit", () => {
      clearTimeout(killTimer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}
