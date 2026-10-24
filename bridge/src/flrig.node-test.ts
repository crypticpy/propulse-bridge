import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import {
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { RigController } from "./rig.js";
import type { RigStatus } from "./types.js";

/**
 * Flrig 2.0.0 driving Hamlib's simic7300 over a pty, every exchange recorded
 * verbatim (see the fixture's note). The fake answers only what was recorded:
 * a request with no recorded exchange fails the test instead of getting an
 * invented reply.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECORDING = JSON.parse(
  readFileSync(
    path.resolve(HERE, "../src/fixtures/flrig-2.0-ic7300-sim.json"),
    "utf-8",
  ),
) as { exchanges: Array<{ method: string; params: string; response: string }> };

const valueOf = (body: string) =>
  /<value>(?:<[^>]+>)?([^<]*)/.exec(body)?.[1].trim() ?? null;

/** What each recorded setter changes, read back by its getter. */
const SETTER_STATE: Record<string, string> = {
  "rig.set_frequency": "rig.get_vfo",
  "rig.set_mode": "rig.get_mode",
  "rig.set_AB": "rig.get_AB",
  "rig.set_ptt": "rig.get_ptt",
};

interface FakeFlrig {
  port: number;
  /** "method params" for every request, in order. */
  received: string[];
  /** Requests the recording has no answer for. */
  unrecorded: string[];
  close(): Promise<void>;
}

async function startFakeFlrig(): Promise<FakeFlrig> {
  const received: string[] = [];
  const unrecorded: string[] = [];
  // The radio's state, as the first recorded read of each getter shows it.
  const state = new Map<string, string>();
  for (const e of RECORDING.exchanges) {
    if (e.params === "" && !state.has(e.method)) {
      state.set(e.method, valueOf(e.response) ?? "");
    }
  }

  const server: Server = createHttpServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString("utf-8")));
    req.on("end", () => {
      const method = /<methodName>([^<]+)<\/methodName>/.exec(body)?.[1] ?? "";
      const params = /<params>([\s\S]*)<\/params>/.exec(body)?.[1] ?? "";
      received.push(`${method} ${params}`.trim());

      const getter = params === "" && state.has(method);
      const exchange = RECORDING.exchanges.find((e) =>
        getter
          ? e.method === method &&
            e.params === "" &&
            valueOf(e.response) === state.get(method)
          : e.method === method && e.params === params,
      );
      if (!exchange) {
        unrecorded.push(`${method} ${params}`.trim());
        res.writeHead(500).end();
        return;
      }
      const reads = SETTER_STATE[method];
      if (reads && !exchange.response.includes("<fault>")) {
        state.set(reads, valueOf(params) ?? "");
      }
      res.writeHead(200, { "Content-Type": "text/xml" });
      res.end(exchange.response);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    received,
    unrecorded,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A port nothing listens on, so the Hamlib probe fails at once. */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(read: () => T | undefined, ms = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - start > ms) throw new Error("timed out");
    await wait(20);
  }
}

async function flrigController(t: test.TestContext) {
  const flrig = await startFakeFlrig();
  const controller = new RigController({
    hamlibPort: await closedPort(),
    flrigPort: flrig.port,
    pollInterval: 50,
  });
  const statuses: RigStatus[] = [];
  controller.onStatus((s) => statuses.push(s));
  t.after(async () => {
    controller.stop();
    await flrig.close();
  });
  return { flrig, controller, statuses };
}

test("with no rigctld answering, Flrig is picked and polled into a status", async (t) => {
  const { flrig, controller, statuses } = await flrigController(t);

  assert.equal(await controller.start(), "flrig");
  const status = await until(() => statuses.find((s) => s.connected));

  assert.deepEqual(
    { ...status, smeter: undefined },
    {
      connected: true,
      frequency: 14074000,
      band: "20m",
      mode: "USB-D",
      vfo: "A",
      ptt: false,
      smeter: undefined,
    },
  );
  assert.deepEqual(flrig.unrecorded, []);
});

test("Flrig sets frequency, mode and VFO with the parameter types it accepts", async (t) => {
  const { flrig, controller, statuses } = await flrigController(t);
  await controller.start();

  await controller.setFrequency(7074000);
  await controller.setMode("USB");
  await controller.setVFO("B");
  await until(() =>
    statuses.find(
      (s) => s.frequency === 7074000 && s.mode === "USB" && s.vfo === "B",
    ),
  );
  await controller.setVFO("A");

  assert.deepEqual(flrig.unrecorded, []);
  assert.ok(
    flrig.received.includes(
      "rig.set_frequency <param><value><double>7074000</double></value></param>",
    ),
  );
});

test("Flrig keys and releases PTT, and the poll reads it back", async (t) => {
  const { flrig, controller, statuses } = await flrigController(t);
  await controller.start();
  await until(() => statuses.find((s) => s.connected));

  await controller.setPTT(true);
  await until(() => statuses.find((s) => s.ptt === true));
  await controller.setPTT(false);
  const released = statuses.length;
  await until(() => statuses.slice(released).find((s) => s.ptt === false));

  assert.deepEqual(flrig.unrecorded, []);
  assert.deepEqual(
    flrig.received.filter((r) => r.startsWith("rig.set_ptt")),
    [
      "rig.set_ptt <param><value><int>1</int></value></param>",
      "rig.set_ptt <param><value><int>0</int></value></param>",
    ],
  );
});

test("a rigctld that answers is picked before Flrig, which is never asked", async (t) => {
  const flrig = await startFakeFlrig();
  // Hamlib 4.6.5 `rigctld -m 1` answers the probe's `f` with its frequency.
  const sockets = new Set<Socket>();
  const rigctld = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on("data", () => socket.write("145000000\n"));
  });
  await new Promise<void>((resolve) => rigctld.listen(0, "127.0.0.1", resolve));
  const controller = new RigController({
    hamlibPort: (rigctld.address() as AddressInfo).port,
    flrigPort: flrig.port,
    pollInterval: 60_000,
  });
  t.after(async () => {
    controller.stop();
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => rigctld.close(() => resolve()));
    await flrig.close();
  });

  assert.equal(await controller.start(), "hamlib");
  assert.deepEqual(flrig.received, []);
});
