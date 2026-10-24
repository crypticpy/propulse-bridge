import assert from "node:assert/strict";
import {
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseTunerCaps, RigController } from "./rig.js";
import type { RigStatus } from "./types.js";

const FIXTURES = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/fixtures",
);
function dumpCaps(file: string): string {
  return (
    JSON.parse(readFileSync(path.join(FIXTURES, file), "utf-8")) as {
      reply: string;
    }
  ).reply;
}

/**
 * Replies recorded from Hamlib 4.6.5 `rigctld -m 1 -t 14532` (dummy rig,
 * started without -P) on 2026-10-17, one command per line on a fresh socket.
 * `t` answers RPRT -11 (Feature not available) because no PTT type is set,
 * which is rigctld's default.
 */
const RIGCTLD_DUMMY_NO_PTT: Record<string, string> = {
  f: "145000000\n",
  m: "FM\n15000\n",
  t: "RPRT -11\n",
  "l STRENGTH": "-33\n",
  v: "VFOA\n",
  "u RIT": "0\n",
  "l RIT": "RPRT -1\n",
  "u XIT": "0\n",
  "l XIT": "RPRT -1\n",
  s: "0\nNone\n",
  "u ANF": "0\n",
  "u FBKIN": "0\n",
  "u VOX": "0\n",
  "l KEYSPD": "0\n",
  "l IF": "0\n",
  "l AGC": "0\n",
  "l RFPOWER_METER_WATTS": "0\n",
  "l SWR": "0\n",
  "l ALC": "0\n",
  "F 14074000": "RPRT 0\n",
  "T 1": "RPRT 0\n",
  "T 0": "RPRT 0\n",
  // Recorded from the same dummy rig on 2026-10-18.
  "\\dump_caps": dumpCaps("rigctld-m1-dump_caps.json"),
  "U TUNER 1": "RPRT 0\n",
  "U TUNER 0": "RPRT 0\n",
  "u TUNER": "0\n",
  "G TUNE": "RPRT 0\n",
};

/** The same rig started with `-P RIG` (CAT PTT), where `t` answers 0. */
const RIGCTLD_DUMMY_CAT_PTT: Record<string, string> = {
  ...RIGCTLD_DUMMY_NO_PTT,
  t: "0\n",
};

interface FakeRigctld {
  port: number;
  received: string[];
  /** Commands whose reply is held back this many ms (simulates a slow poll). */
  delays: Map<string, number>;
  /** Like `delays`, but only for the next time the command is received. */
  delaysOnce: Map<string, number>;
  /** Replies overriding the recording, e.g. to fake a lost radio. */
  overrides: Map<string, string>;
  /** Commands whose multi-line reply is sent one line at a time, this many ms apart. */
  lineGaps: Map<string, number>;
  close(): Promise<void>;
}

/** A rigctld stand-in that answers one command at a time, like the real one. */
async function startFakeRigctld(
  replies: Record<string, string>,
): Promise<FakeRigctld> {
  const received: string[] = [];
  const delays = new Map<string, number>();
  const delaysOnce = new Map<string, number>();
  const overrides = new Map<string, string>();
  const lineGaps = new Map<string, number>();
  const sockets = new Set<Socket>();
  let frequency = replies.f;
  /** Functions switched with `U <FUNC> <0|1>`, read back by `u <FUNC>` as the dummy rig does. */
  const funcs = new Map<string, string>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    let queue = Promise.resolve();
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf-8");
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const cmd = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        received.push(cmd);
        const once = delaysOnce.get(cmd);
        delaysOnce.delete(cmd);
        queue = queue.then(async () => {
          const delay = once ?? delays.get(cmd) ?? 0;
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
          let reply = overrides.get(cmd) ?? replies[cmd] ?? "RPRT -4\n";
          if (cmd === "f" && !overrides.has(cmd)) reply = frequency;
          const setFunc = /^U (\S+) ([01])$/.exec(cmd);
          if (setFunc && reply === "RPRT 0\n")
            funcs.set(setFunc[1], setFunc[2]);
          const getFunc = /^u (\S+)$/.exec(cmd);
          if (getFunc && funcs.has(getFunc[1]) && !overrides.has(cmd)) {
            reply = `${funcs.get(getFunc[1])}\n`;
          }
          if (cmd.startsWith("F ") && reply === "RPRT 0\n") {
            frequency = `${cmd.slice(2)}\n`;
          }
          const gap = lineGaps.get(cmd) ?? 0;
          if (gap === 0) {
            if (!socket.destroyed) socket.write(reply);
            return;
          }
          for (const line of reply.split(/(?<=\n)/)) {
            if (socket.destroyed) return;
            socket.write(line);
            await new Promise((r) => setTimeout(r, gap));
          }
        });
        nl = buffer.indexOf("\n");
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    received,
    delays,
    delaysOnce,
    overrides,
    lineGaps,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

function collect(controller: RigController) {
  const statuses: RigStatus[] = [];
  const errors: Error[] = [];
  controller.onStatus((s) => statuses.push(s));
  controller.onError((e) => errors.push(e));
  return { statuses, errors };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a rigctld without CAT PTT stays connected and reports PTT as unknown", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_NO_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses, errors } = collect(controller);

  assert.equal(await controller.start(), "hamlib");
  // Well past the 10-consecutive-error threshold at a 10 ms poll.
  await wait(600);

  assert.deepEqual(
    errors.map((e) => e.message),
    [],
    "an unavailable PTT read must not count as a lost rig",
  );
  assert.equal(controller.getBackend(), "hamlib");
  const last = statuses.at(-1);
  assert.equal(last?.connected, true);
  assert.equal(last?.frequency, 145_000_000);
  assert.equal(last?.mode, "FM");
  assert.equal(last?.ptt, undefined);
  assert.equal(
    fake.received.filter((c) => c === "t").length,
    1,
    "PTT is not re-queried every poll once rigctld says it is unavailable",
  );
});

test("a real transport failure still disconnects the rig", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_NO_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses, errors } = collect(controller);

  assert.equal(await controller.start(), "hamlib");
  // RPRT -6 is RIG_EIO: the radio stopped answering rigctld.
  fake.overrides.set("f", "RPRT -6\n");
  await wait(600);

  assert.match(errors.at(-1)?.message ?? "", /Rig connection lost/);
  assert.equal(statuses.at(-1)?.connected, false);
});

test("a command sent while a poll is in flight waits its turn instead of failing", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  collect(controller);

  assert.equal(await controller.start(), "hamlib");
  // Hold the poll's S-meter read so the set lands while it is outstanding.
  fake.delays.set("l STRENGTH", 150);
  await wait(30);

  await controller.setFrequency(14_074_000);
  assert.ok(fake.received.includes("F 14074000"));

  fake.delays.clear();
  await wait(100);
  assert.equal(controller.getStatusSnapshot().frequency, 14_074_000);
});

test("the two-line split reply does not leak into the next command's answer", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  // Deliver the split reply's second line late, after the bridge could
  // already have sent its next command.
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses, errors } = collect(controller);
  fake.lineGaps.set("s", 20);

  assert.equal(await controller.start(), "hamlib");
  await wait(300);

  assert.deepEqual(
    errors.map((e) => e.message),
    [],
  );
  const last = statuses.at(-1);
  assert.equal(last?.connected, true);
  assert.equal(last?.frequency, 145_000_000);
  assert.equal(last?.split, false);
  assert.equal(last?.anf, false);
  assert.equal(last?.qsk, false);
});

test("an RPRT error ends a two-line reply at once instead of timing out", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { errors } = collect(controller);

  assert.equal(await controller.start(), "hamlib");
  // `m` normally answers two lines; on I/O failure rigctld sends one RPRT.
  fake.overrides.set("m", "RPRT -6\n");
  // Ten failed polls inside 600 ms is only possible without the 3 s timeout.
  await wait(600);

  assert.match(errors.at(-1)?.message ?? "", /Rig connection lost.*getMode/);
});

test("every status carries its band, and a retune reports one band change", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    controller.stop();
    await fake.close();
  });
  const { statuses } = collect(controller);
  const changes: unknown[] = [];
  controller.onBandChange((c) => changes.push(c));

  assert.equal(await controller.start(), "hamlib");
  await wait(100);
  // The dummy rig starts on 145 MHz.
  assert.equal(statuses.at(-1)?.band, "2m");
  assert.equal(controller.getStatusSnapshot().band, "2m");

  await controller.setFrequency(14_074_000);
  await wait(100);
  assert.equal(statuses.at(-1)?.band, "20m");
  assert.deepEqual(changes, [], "not reported before the band has settled");

  await wait(900);
  assert.deepEqual(changes, [{ from: "2m", to: "20m", frequency: 14_074_000 }]);
});

test("tuner abilities are read from the rig's dump_caps", () => {
  assert.deepEqual(parseTunerCaps(dumpCaps("rigctld-m1-dump_caps.json")), {
    tunerFunc: true,
    tuneOp: true,
  });
  assert.deepEqual(
    parseTunerCaps(dumpCaps("rigctl-m3073-ic7300-dump_caps.json")),
    { tunerFunc: true, tuneOp: true },
  );
  // The FT-817 has no internal tuner.
  assert.deepEqual(
    parseTunerCaps(dumpCaps("rigctl-m1020-ft817-dump_caps.json")),
    { tunerFunc: false, tuneOp: false },
  );
});

test("Hamlib: tuner on/off is confirmed by reading it back, and a tune is started", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses } = collect(controller);
  assert.equal(await controller.start(), "hamlib");

  assert.deepEqual(await controller.tune("on"), {
    action: "on",
    result: "done",
    tuner: "on",
  });
  await wait(50);
  assert.equal(statuses.at(-1)?.tuner, "on");

  assert.deepEqual(await controller.tune("start"), {
    action: "start",
    result: "started",
    tuner: null,
  });
  assert.ok(fake.received.includes("G TUNE"));

  assert.deepEqual(await controller.tune("off"), {
    action: "off",
    result: "done",
    tuner: "off",
  });
  assert.equal(
    fake.received.filter((c) => c === "\\dump_caps").length,
    1,
    "caps are read once per connection",
  );
});

test("Hamlib: a rig without a tuner refuses instead of sending the command", async (t) => {
  const fake = await startFakeRigctld({
    ...RIGCTLD_DUMMY_CAT_PTT,
    "\\dump_caps": dumpCaps("rigctl-m1020-ft817-dump_caps.json"),
  });
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  assert.equal(await controller.start(), "hamlib");

  await assert.rejects(controller.tune("start"), /no tuner Hamlib can start/);
  await assert.rejects(controller.tune("on"), /no tuner Hamlib can switch/);
  assert.ok(!fake.received.includes("G TUNE"));
  assert.ok(!fake.received.some((c) => c.startsWith("U TUNER")));
});

test("stop() during start() cancels the start instead of leaving a polling controller", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses } = collect(controller);
  // Hold the probe's frequency read so stop() lands while start() waits on it.
  fake.delaysOnce.set("f", 200);

  const starting = controller.start();
  await wait(50);
  await controller.stop();
  assert.equal(await starting, "none");

  const sent = fake.received.length;
  await wait(300);
  assert.deepEqual(
    fake.received.slice(sent),
    [],
    "a stopped controller kept polling the radio",
  );
  assert.equal(controller.getBackend(), "none");
  assert.ok(!statuses.some((s) => s.connected));
});

test("an answer rigctld sends after the timeout is not taken as the next command's reply", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses, errors } = collect(controller);

  assert.equal(await controller.start(), "hamlib");
  await wait(100);
  // One frequency read answered after the bridge's 3 s timeout, as rigctld
  // does when the radio is slow to reply and it retries.
  fake.delaysOnce.set("f", 3_500);
  const stallStart = statuses.length;
  await wait(4_000);
  const reads = fake.received.length;
  await wait(500);

  assert.ok(
    fake.received.slice(reads).includes("f"),
    "polling resumed after the timeout",
  );
  // A status is sent only when it changes, so any reply read against the
  // wrong command shows up here.
  for (const s of statuses.slice(stallStart).filter((x) => x.connected)) {
    assert.equal(s.frequency, 145_000_000);
    assert.equal(s.mode, "FM");
    assert.equal(s.ptt, false, "a reply from another command was read as PTT");
  }
  assert.ok(
    !errors.some((e) => /Rig connection lost/.test(e.message)),
    "one slow reply is not a lost rig",
  );
  const now = controller.getStatusSnapshot();
  assert.equal(now.connected, true);
  assert.equal(now.frequency, 145_000_000);
  assert.equal(now.ptt, false);
});

test("Hamlib: the tuner shows on the first status, and a front-panel change on a later poll (#5465)", async (t) => {
  const fake = await startFakeRigctld(RIGCTLD_DUMMY_CAT_PTT);
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses } = collect(controller);
  assert.equal(await controller.start(), "hamlib");

  await wait(100);
  const first = statuses.find((s) => s.connected);
  assert.equal(first?.tuner, "off", "known before any tuner command");

  // The operator presses TUNER on the radio.
  fake.overrides.set("u TUNER", "1\n");
  const deadline = Date.now() + 3_000;
  while (statuses.at(-1)?.tuner !== "on" && Date.now() < deadline) {
    await wait(20);
  }
  assert.equal(statuses.at(-1)?.tuner, "on");
  assert.equal(
    fake.received.filter((c) => c === "\\dump_caps").length,
    1,
    "caps are read once per connection",
  );
  const polls = fake.received.filter((c) => c === "f").length;
  const reads = fake.received.filter((c) => c === "u TUNER").length;
  assert.ok(reads <= Math.ceil(polls / 4), `read every few polls (${reads} of ${polls})`);
});

test("Hamlib: a rig without a tuner is not asked for one, and reports none", async (t) => {
  const fake = await startFakeRigctld({
    ...RIGCTLD_DUMMY_CAT_PTT,
    "\\dump_caps": dumpCaps("rigctl-m1020-ft817-dump_caps.json"),
  });
  const controller = new RigController({
    hamlibPort: fake.port,
    flrigPort: 1,
    pollInterval: 10,
  });
  t.after(async () => {
    await controller.stop();
    await fake.close();
  });
  const { statuses } = collect(controller);
  assert.equal(await controller.start(), "hamlib");
  await wait(150);
  assert.ok(statuses.some((s) => s.connected));
  assert.ok(statuses.every((s) => s.tuner === undefined));
  assert.ok(!fake.received.includes("u TUNER"));
});
