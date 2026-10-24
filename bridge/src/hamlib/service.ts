/**
 * Bridge-facing managed Hamlib: answers the `hamlib.*` messages, owns the one
 * ManagedRigctld, and hands its port to the rig controller each time it is
 * ready. server.ts wires this in; everything Hamlib-specific lives here.
 *
 * Messages (client → bridge, each answered with `<type>.ack` or `error`):
 * - `hamlib.status`  → { installed, version?, installHint?, managed }
 * - `hamlib.models`  → { models: HamlibModel[] }
 * - `hamlib.start`   ManagedRigConfig → { managed }
 * - `hamlib.stop`    → { managed }
 * - `hamlib.ports`   → { ports: SerialPortInfo[] } (every serial port, for the picker)
 * Broadcast: `hamlib.state` with the ManagedRigctldStatus on every change.
 */

import {
  detectHamlib,
  hamlibInstallHint,
  runTool,
  type HamlibInstall,
} from "./binary.js";
import {
  ManagedRigctld,
  parseManagedRigConfig,
  type ManagedRigConfig,
  type ManagedRigctldStatus,
} from "./managedRigctld.js";
import { parseRigctlModelList, type HamlibModel } from "./models.js";
import {
  clearRigctldPid,
  reapOrphanedRigctld,
  recordRigctldPid,
} from "./orphan.js";
import {
  clearManagedRigConfig,
  loadManagedRigConfig,
  saveManagedRigConfig,
} from "./store.js";

export const HAMLIB_MESSAGE_TYPES = {
  STATUS: "hamlib.status",
  MODELS: "hamlib.models",
  START: "hamlib.start",
  STOP: "hamlib.stop",
  PORTS: "hamlib.ports",
  STATE: "hamlib.state",
} as const;

/** A serial port the bridge can see, for the radio port picker. */
export interface SerialPortInfo {
  path: string;
  /** USB maker string, e.g. "Silicon Labs", "FTDI" */
  manufacturer?: string;
  vendorId?: string;
  productId?: string;
}

export interface HamlibStatusPayload {
  installed: boolean;
  version?: string;
  /** How to install Hamlib on this platform, when it is missing */
  installHint?: string;
  managed: ManagedRigctldStatus;
}

export interface HamlibServiceHooks {
  /** Managed rigctld is answering on this port: connect the rig controller. */
  onRigReady: (port: number) => void;
  /** Managed rigctld was stopped by the operator: drop the rig controller. */
  onRigStopped: () => void;
  /** Push `hamlib.state` to every client. */
  broadcastState: (status: ManagedRigctldStatus) => void;
  log: (
    level: "info" | "warn",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  /** Every serial port on the machine (serialport's SerialPort.list). */
  listPorts: () => Promise<SerialPortInfo[]>;
}

export type HamlibReply =
  { ok: true; payload: unknown } | { ok: false; code: string; message: string };

export class HamlibService {
  private readonly hooks: HamlibServiceHooks;
  private install: HamlibInstall | null = null;
  private models: HamlibModel[] | null = null;
  private managed: ManagedRigctld | null = null;
  private stopped: ManagedRigctldStatus = { state: "stopped", restarts: 0 };
  private reaped = false;
  /**
   * Bumped by every start and stop (bootstrap included). A start that a later
   * request overtook while it was still detecting Hamlib or ending an
   * orphan stops there, so a Stop is never undone by the Start before it.
   */
  private lifecycle = 0;
  /** The config save in flight, which a stop waits for before clearing. */
  private saving: Promise<void> = Promise.resolve();

  constructor(hooks: HamlibServiceHooks) {
    this.hooks = hooks;
  }

  /** At bridge start: bring back the radio the operator chose last time. */
  async bootstrap(): Promise<void> {
    const config = await loadManagedRigConfig();
    if (!config) return;
    const result = await this.start(config, { persist: false });
    if (!result.ok) {
      this.hooks.log("warn", "Managed rigctld did not start at boot", {
        code: result.code,
        error: result.message,
      });
    }
  }

  async shutdown(): Promise<void> {
    await this.managed?.stop();
  }

  /** True when the type is one of ours; the reply is then always produced. */
  handles(type: string): boolean {
    return (
      type === HAMLIB_MESSAGE_TYPES.STATUS ||
      type === HAMLIB_MESSAGE_TYPES.MODELS ||
      type === HAMLIB_MESSAGE_TYPES.START ||
      type === HAMLIB_MESSAGE_TYPES.STOP ||
      type === HAMLIB_MESSAGE_TYPES.PORTS
    );
  }

  async handle(type: string, payload: unknown): Promise<HamlibReply> {
    switch (type) {
      case HAMLIB_MESSAGE_TYPES.STATUS:
        return { ok: true, payload: await this.status() };
      case HAMLIB_MESSAGE_TYPES.MODELS:
        return this.listModels();
      case HAMLIB_MESSAGE_TYPES.START: {
        const parsed = parseManagedRigConfig(payload);
        if (!parsed.ok) {
          return {
            ok: false,
            code: "HAMLIB_INVALID_CONFIG",
            message: parsed.error,
          };
        }
        return this.start(parsed.config, { persist: true });
      }
      case HAMLIB_MESSAGE_TYPES.STOP:
        return this.stop();
      case HAMLIB_MESSAGE_TYPES.PORTS:
        try {
          return { ok: true, payload: { ports: await this.hooks.listPorts() } };
        } catch (err) {
          // Listing needs udevadm on Linux, which a container or a minimal
          // install may not have. The port can still be typed, so answer
          // with none rather than fail the picker.
          this.hooks.log("warn", "Could not list serial ports", {
            error: err instanceof Error ? err.message : String(err),
          });
          return { ok: true, payload: { ports: [] } };
        }
      default:
        return { ok: false, code: "UNKNOWN_MESSAGE_TYPE", message: type };
    }
  }

  private async detect(): Promise<HamlibInstall> {
    // Re-detect while missing, so installing Hamlib needs no bridge restart.
    if (!this.install?.tools.rigctld) this.install = await detectHamlib();
    return this.install;
  }

  /** The port the managed rigctld answers on, while it is running. */
  runningPort(): number | null {
    const status = this.managedStatus();
    return status.state === "running" && status.port !== undefined
      ? status.port
      : null;
  }

  /**
   * Serial ports the managed rigctld holds, or is about to reopen: while it
   * starts, runs, or retries a radio that is not answering. A failed or
   * stopped rigctld holds nothing.
   */
  heldPorts(): string[] {
    const status = this.managedStatus();
    if (status.state === "stopped" || status.state === "failed") return [];
    return [status.config?.device, status.config?.pttDevice].filter(
      (port): port is string => Boolean(port),
    );
  }

  private managedStatus(): ManagedRigctldStatus {
    return this.managed?.getStatus() ?? this.stopped;
  }

  private async status(): Promise<HamlibStatusPayload> {
    const install = await this.detect();
    const installed = Boolean(install.tools.rigctld);
    return {
      installed,
      ...(install.version ? { version: install.version } : {}),
      ...(installed
        ? {}
        : { installHint: hamlibInstallHint(process.platform) }),
      managed: this.managedStatus(),
    };
  }

  private async listModels(): Promise<HamlibReply> {
    if (this.models) return { ok: true, payload: { models: this.models } };
    const install = await this.detect();
    // rigctl prints the list; rigctld accepts -l too on every 4.x build.
    const tool = install.tools.rigctl ?? install.tools.rigctld;
    if (!tool) return this.notInstalled();
    try {
      const models = parseRigctlModelList(await runTool(tool, ["-l"]));
      if (models.length === 0) {
        return {
          ok: false,
          code: "HAMLIB_MODELS_FAILED",
          message: "Hamlib printed no radio models",
        };
      }
      this.models = models;
      return { ok: true, payload: { models } };
    } catch (err) {
      return {
        ok: false,
        code: "HAMLIB_MODELS_FAILED",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async start(
    config: ManagedRigConfig,
    { persist }: { persist: boolean },
  ): Promise<HamlibReply> {
    const generation = ++this.lifecycle;
    const overtaken = (): HamlibReply => ({
      ok: true,
      payload: { managed: this.managedStatus() },
    });
    const install = await this.detect();
    if (generation !== this.lifecycle) return overtaken();
    const binary = install.tools.rigctld;
    if (!binary) return this.notInstalled();

    if (!this.reaped) {
      this.reaped = true;
      const orphan = await reapOrphanedRigctld();
      if (orphan !== null) {
        this.hooks.log(
          "warn",
          "Ended the rigctld a previous bridge left running",
          { pid: orphan },
        );
        // Give it a moment to close the radio's serial port.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (generation !== this.lifecycle) return overtaken();

    if (!this.managed) {
      this.managed = new ManagedRigctld(binary);
      this.managed.onStatus((status) => {
        this.hooks.broadcastState(status);
        const record =
          status.pid !== undefined
            ? recordRigctldPid(status.pid)
            : clearRigctldPid();
        record.catch((err: unknown) =>
          this.hooks.log("warn", "Could not record the rigctld pid", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
      this.managed.onReady((port) => {
        this.hooks.log("info", "Managed rigctld ready", { port });
        this.hooks.onRigReady(port);
      });
    }
    if (persist) {
      this.saving = saveManagedRigConfig(config);
      await this.saving;
      if (generation !== this.lifecycle) return overtaken();
    }
    // From here ManagedRigctld orders its own starts and stops.
    await this.managed.start(config);
    this.hooks.log("info", "Managed rigctld started", { model: config.model });
    return { ok: true, payload: { managed: this.managedStatus() } };
  }

  private async stop(): Promise<HamlibReply> {
    this.lifecycle += 1;
    const wasManaging = this.managedStatus().state !== "stopped";
    await this.managed?.stop();
    // A start's save already under way must not land after the clear.
    await this.saving.catch(() => undefined);
    await clearManagedRigConfig();
    if (wasManaging) this.hooks.onRigStopped();
    return { ok: true, payload: { managed: this.managedStatus() } };
  }

  private notInstalled(): HamlibReply {
    return {
      ok: false,
      code: "HAMLIB_NOT_INSTALLED",
      message: `Hamlib's rigctld was not found. ${hamlibInstallHint(process.platform)}`,
    };
  }
}
