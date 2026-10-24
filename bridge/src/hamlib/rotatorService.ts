/**
 * Bridge-facing managed rotctld (#5063): answers the `hamlib.rotator.*`
 * messages, owns the one ManagedRotctld, and hands its port to the rotor
 * client each time it is ready. It mirrors HamlibService (the managed
 * rigctld); server.ts wires it in.
 *
 * Messages (client → bridge, each answered with `<type>.ack` or `error`):
 * - `hamlib.rotator.status`  → { installed, version?, installHint?, managed }
 * - `hamlib.rotator.models`  → { models: HamlibModel[] }
 * - `hamlib.rotator.start`   ManagedRotatorConfig → { managed }
 * - `hamlib.rotator.stop`    → { managed }
 * Serial ports for the picker come from `hamlib.ports`.
 * Broadcast: `hamlib.rotator.state` with the ManagedRotctldStatus on every
 * change.
 */

import {
  detectHamlib,
  hamlibInstallHint,
  runTool,
  type HamlibInstall,
} from "./binary.js";
import {
  ManagedRotctld,
  parseManagedRotatorConfig,
  type ManagedRotatorConfig,
  type ManagedRotctldStatus,
} from "./managedRotctld.js";
import { parseRigctlModelList, type HamlibModel } from "./models.js";
import {
  reapOrphanedDaemon,
  recordDaemonPid,
  clearDaemonPid,
  rotctldPidFile,
} from "./orphan.js";
import type { HamlibReply } from "./service.js";
import {
  clearManagedRotatorConfig,
  loadManagedRotatorConfig,
  saveManagedRotatorConfig,
} from "./store.js";

export const ROTATOR_MESSAGE_TYPES = {
  STATUS: "hamlib.rotator.status",
  MODELS: "hamlib.rotator.models",
  START: "hamlib.rotator.start",
  STOP: "hamlib.rotator.stop",
  STATE: "hamlib.rotator.state",
} as const;

export interface RotatorStatusPayload {
  installed: boolean;
  version?: string;
  /** How to install Hamlib on this platform, when rotctld is missing */
  installHint?: string;
  managed: ManagedRotctldStatus;
}

export interface RotatorServiceHooks {
  /** Managed rotctld is answering on this port: point the rotor client at it. */
  onRotatorReady: (port: number) => void;
  /** Managed rotctld was stopped by the operator: drop it as the endpoint. */
  onRotatorStopped: () => void;
  /** Push `hamlib.rotator.state` to every client. */
  broadcastState: (status: ManagedRotctldStatus) => void;
  log: (
    level: "info" | "warn",
    message: string,
    data?: Record<string, unknown>,
  ) => void;
  /** Null when rotator control is allowed; otherwise why not (BRIDGE_ROTOR=0). */
  refusal: () => string | null;
}

export class RotatorService {
  private readonly hooks: RotatorServiceHooks;
  private install: HamlibInstall | null = null;
  private models: HamlibModel[] | null = null;
  private managed: ManagedRotctld | null = null;
  private stopped: ManagedRotctldStatus = { state: "stopped", restarts: 0 };
  private reaped = false;
  /** Bumped by every start and stop; see HamlibService.lifecycle. */
  private lifecycle = 0;
  /** The config save in flight, which a stop waits for before clearing. */
  private saving: Promise<void> = Promise.resolve();

  constructor(hooks: RotatorServiceHooks) {
    this.hooks = hooks;
  }

  /** At bridge start: bring back the rotator the operator chose last time. */
  async bootstrap(): Promise<void> {
    const config = await loadManagedRotatorConfig();
    if (!config) return;
    const result = await this.start(config, { persist: false });
    if (!result.ok) {
      this.hooks.log("warn", "Managed rotctld did not start at boot", {
        code: result.code,
        error: result.message,
      });
    }
  }

  async shutdown(): Promise<void> {
    await this.managed?.stop();
  }

  handles(type: string): boolean {
    return (
      type === ROTATOR_MESSAGE_TYPES.STATUS ||
      type === ROTATOR_MESSAGE_TYPES.MODELS ||
      type === ROTATOR_MESSAGE_TYPES.START ||
      type === ROTATOR_MESSAGE_TYPES.STOP
    );
  }

  async handle(type: string, payload: unknown): Promise<HamlibReply> {
    switch (type) {
      case ROTATOR_MESSAGE_TYPES.STATUS:
        return { ok: true, payload: await this.status() };
      case ROTATOR_MESSAGE_TYPES.MODELS:
        return this.listModels();
      case ROTATOR_MESSAGE_TYPES.START: {
        const refusal = this.hooks.refusal();
        if (refusal) {
          return { ok: false, code: "ROTOR_UNAVAILABLE", message: refusal };
        }
        const parsed = parseManagedRotatorConfig(payload);
        if (!parsed.ok) {
          return {
            ok: false,
            code: "HAMLIB_INVALID_CONFIG",
            message: parsed.error,
          };
        }
        return this.start(parsed.config, { persist: true });
      }
      case ROTATOR_MESSAGE_TYPES.STOP:
        return this.stop();
      default:
        return { ok: false, code: "UNKNOWN_MESSAGE_TYPE", message: type };
    }
  }

  /** The port the managed rotctld answers on, while it is running. */
  runningPort(): number | null {
    const status = this.managedStatus();
    return status.state === "running" && status.port !== undefined
      ? status.port
      : null;
  }

  /**
   * The serial port the managed rotctld holds, or is about to reopen, so the
   * CAT scan leaves it alone. A failed or stopped rotctld holds nothing.
   */
  heldPorts(): string[] {
    const status = this.managedStatus();
    if (status.state === "stopped" || status.state === "failed") return [];
    return status.config?.device ? [status.config.device] : [];
  }

  private managedStatus(): ManagedRotctldStatus {
    return this.managed?.getStatus() ?? this.stopped;
  }

  private async detect(): Promise<HamlibInstall> {
    // Re-detect while missing, so installing Hamlib needs no bridge restart.
    if (!this.install?.tools.rotctld) this.install = await detectHamlib();
    return this.install;
  }

  private async status(): Promise<RotatorStatusPayload> {
    const install = await this.detect();
    const installed = Boolean(install.tools.rotctld);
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
    const tool = install.tools.rotctl ?? install.tools.rotctld;
    if (!tool) return this.notInstalled();
    try {
      const models = parseRigctlModelList(await runTool(tool, ["-l"]));
      if (models.length === 0) {
        return {
          ok: false,
          code: "HAMLIB_MODELS_FAILED",
          message: "Hamlib printed no rotator models",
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
    config: ManagedRotatorConfig,
    { persist }: { persist: boolean },
  ): Promise<HamlibReply> {
    const generation = ++this.lifecycle;
    const overtaken = (): HamlibReply => ({
      ok: true,
      payload: { managed: this.managedStatus() },
    });
    const install = await this.detect();
    if (generation !== this.lifecycle) return overtaken();
    const binary = install.tools.rotctld;
    if (!binary) return this.notInstalled();

    if (!this.reaped) {
      this.reaped = true;
      const orphan = await reapOrphanedDaemon("rotctld", rotctldPidFile());
      if (orphan !== null) {
        this.hooks.log(
          "warn",
          "Ended the rotctld a previous bridge left running",
          { pid: orphan },
        );
        // Give it a moment to close the controller's serial port.
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    if (generation !== this.lifecycle) return overtaken();

    if (!this.managed) {
      this.managed = new ManagedRotctld(binary);
      this.managed.onStatus((status) => {
        this.hooks.broadcastState(status);
        const record =
          status.pid !== undefined
            ? recordDaemonPid(status.pid, rotctldPidFile())
            : clearDaemonPid(rotctldPidFile());
        record.catch((err: unknown) =>
          this.hooks.log("warn", "Could not record the rotctld pid", {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      });
      this.managed.onReady((port) => {
        this.hooks.log("info", "Managed rotctld ready", { port });
        this.hooks.onRotatorReady(port);
      });
    }
    if (persist) {
      this.saving = saveManagedRotatorConfig(config);
      await this.saving;
      if (generation !== this.lifecycle) return overtaken();
    }
    await this.managed.start(config);
    this.hooks.log("info", "Managed rotctld started", { model: config.model });
    return { ok: true, payload: { managed: this.managedStatus() } };
  }

  private async stop(): Promise<HamlibReply> {
    this.lifecycle += 1;
    const wasManaging = this.managedStatus().state !== "stopped";
    await this.managed?.stop();
    await this.saving.catch(() => undefined);
    await clearManagedRotatorConfig();
    if (wasManaging) this.hooks.onRotatorStopped();
    return { ok: true, payload: { managed: this.managedStatus() } };
  }

  private notInstalled(): HamlibReply {
    return {
      ok: false,
      code: "HAMLIB_NOT_INSTALLED",
      message: `Hamlib's rotctld was not found. ${hamlibInstallHint(process.platform)}`,
    };
  }
}
