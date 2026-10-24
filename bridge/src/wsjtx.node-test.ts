import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { WSJTXListener } from "./wsjtx.js";
import type { WSJTXDecode } from "./types.js";

// Constructed fixtures follow NetworkMessage.hpp schema 2; not recorded datagrams.
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const f64 = (n: number) => { const b = Buffer.alloc(8); b.writeDoubleBE(n); return b; };
const str = (s: string) => { const b = Buffer.from(s); return Buffer.concat([u32(b.length), b]); };
const bool = (v: boolean) => Buffer.from([v ? 1 : 0]);
const header = (type: number, id: string) => Buffer.concat([u32(0xadbccbda), u32(2), u32(type), str(id)]);
const status = (id: string, frequency: number, mode = "FT8") => Buffer.concat([
  header(1, id), u64(frequency), str(mode), str(""), str(""), str(mode), bool(false), bool(false), bool(true), u32(1200), u32(1200), str("N0TEST"), str("EM38"), str(""),
]);
const decode = (id: string, isNew = true, offAir = false) => Buffer.concat([
  header(2, id), bool(isNew), u32(50_000), u32(0xfffffff6), f64(0.2), u32(1234), str("~"), str("CQ N0TEST EM38"), bool(false), bool(offAir),
]);
function fixture() {
  const listener = new WSJTXListener();
  const decodes: WSJTXDecode[] = [];
  listener.onDecode(value => decodes.push(value));
  // Exercise the actual datagram parser without opening a UDP socket.
  const send = (data: Buffer) => (listener as unknown as { handleDatagram(data: Buffer): void }).handleDatagram(data);
  return { listener, decodes, send };
}

test("captures dial context per instance and preserves previous decodes after retuning", () => {
  const { send, decodes } = fixture();
  send(status("A", 7_074_125)); send(status("B", 14_074_000, "FT4"));
  send(decode("A")); send(decode("B")); send(status("A", 21_074_000)); send(decode("A"));
  assert.deepEqual(decodes.map(d => [d.dialFrequencyHz, d.dialMode]), [[7_074_125, "FT8"], [14_074_000, "FT4"], [21_074_000, "FT8"]]);
  assert.equal(decodes[0].deltaFrequency, 1234);
  assert.equal(decodes[0].mode, "~");
  assert.ok(Number.isFinite(decodes[0].receivedAt));
});

test("does not infer dial context for unknown, replayed, off-air or invalid-frequency decodes", () => {
  const { send, decodes } = fixture();
  send(decode("unknown")); send(status("A", 7_074_000));
  send(decode("A", false)); send(decode("A", true, true));
  send(status("A", 0)); send(decode("A"));
  assert.ok(decodes.every(d => d.dialFrequencyHz === undefined && d.dialMode === undefined));
  assert.equal(decodes[2].offAir, true);
});

test("drops context after inactivity, close and stop but retains it across active heartbeats", () => {
  let now = 1_000_000;
  const clock = mock.method(performance, "now", () => now);
  try {
    const { send, decodes, listener } = fixture();
    send(status("A", 7_074_000));
    for (let i = 0; i < 10; i++) { now += 15_000; send(header(0, "A")); }
    send(decode("A")); assert.equal(decodes.at(-1)?.dialFrequencyHz, 7_074_000);
    now += 120_000; send(decode("A")); assert.equal(decodes.at(-1)?.dialFrequencyHz, undefined);
    send(status("A", 14_074_000)); send(header(6, "A")); send(decode("A"));
    assert.equal(decodes.at(-1)?.dialFrequencyHz, undefined);
    send(status("A", 21_074_000)); listener.stop(); send(decode("A"));
    assert.equal(decodes.at(-1)?.dialFrequencyHz, undefined);
  } finally { clock.mock.restore(); }
});

test("bounds retained contexts and keeps the most recently active instances", () => {
  const { send, decodes } = fixture();
  for (let i = 0; i < 65; i++) send(status(String(i), 7_074_000));
  send(decode("64")); assert.equal(decodes.at(-1)?.dialFrequencyHz, 7_074_000);
  send(decode("0")); assert.equal(decodes.at(-1)?.dialFrequencyHz, undefined);
});

// Schema-2 heartbeat may contain only the header (NetworkMessage.hpp).
test("forwards heartbeat presence by instance without inventing Status", () => {
  const { listener, send } = fixture();
  const heartbeats: string[] = [];
  let statuses = 0;
  listener.onStatus(() => statuses++);
  const dispose = listener.onHeartbeat(id => heartbeats.push(id));
  send(header(0, "A")); send(header(0, "B"));
  assert.deepEqual(heartbeats, ["A", "B"]);
  assert.equal(statuses, 0);
  dispose(); send(header(0, "A"));
  assert.deepEqual(heartbeats, ["A", "B"]);
});


test("Replay recovery targets the observed UDP endpoint and rate-limits all requests", () => {
  let now = 1_000_000;
  const clock = mock.method(performance, "now", () => now);
  try {
    const { listener } = fixture();
    const sent: { packet: Buffer; port: number; address: string }[] = [];
    const internal = listener as unknown as { socket: unknown; handleDatagram(packet: Buffer, sender: unknown): void };
    internal.socket = { send: (packet: Buffer, port: number, address: string) => sent.push({ packet, port, address }) };
    const sender = { address: "127.0.0.1", port: 2238, family: "IPv4", size: 0 };
    internal.handleDatagram(status("A", 7_074_000), sender);
    listener.requestStatus(); // browser reconnect
    assert.deepEqual(sent[0], { packet: header(7, "A"), port: 2238, address: "127.0.0.1" });
    listener.requestStatus("A"); assert.equal(sent.length, 1);
    now += 31_000;
    internal.handleDatagram(header(0, "A"), sender); // resumed presence
    assert.equal(sent.length, 2);
    for (let i = 0; i < 20; i++) {
      listener.requestStatus("A"); assert.equal(sent.length, 2 + i);
      now += 15_000; internal.handleDatagram(header(0, "A"), sender);
      assert.equal(sent.length, 3 + i); // retry until fresh Status
    }
    internal.handleDatagram(status("A", 14_074_000), sender);
    now += 15_000; internal.handleDatagram(header(0, "A"), sender);
    assert.equal(sent.length, 22); // Status completes recovery
    listener.requestStatus("unknown"); assert.equal(sent.length, 22);
  } finally { clock.mock.restore(); }
});


test("forwards a constructed full schema-3 Heartbeat (not a recording)", () => {
  const { listener, send } = fixture();
  const received: string[] = [];
  listener.onHeartbeat(id => received.push(id));
  send(Buffer.concat([u32(0xadbccbda), u32(3), u32(0), str("A"), u32(3), str("fixture-version"), str("fixture-revision")]));
  assert.deepEqual(received, ["A"]);
});


test("suppresses synchronous recovery history before fan-out and statistics, but not unsent requests", () => {
  const { listener, send, decodes } = fixture();
  send(status("A", 7_074_000));
  listener.requestStatus("A"); // no socket or observed endpoint: no Replay sent
  send(decode("A", false));
  assert.equal(decodes.length, 1);
  const internal = listener as unknown as { socket: unknown; handleDatagram(packet: Buffer, sender: unknown): void };
  internal.handleDatagram(status("A", 7_074_000), { address: "127.0.0.1", port: 2238, family: "IPv4", size: 0 });
  internal.socket = { send: () => { send(decode("A", false)); send(decode("A")); } };
  listener.requestStatus();
  assert.equal(decodes.length, 2);
  assert.equal(decodes.at(-1)?.isNew, true);
  assert.equal(listener.getStats().A.decodesPerMinute, 2);
  send(status("A", 7_074_000)); send(decode("A", false));
  assert.equal(decodes.length, 3);
  assert.equal(listener.getStats().A.decodesPerMinute, 3);
});


test("a Replay send error callback rolls back only that request's suppression window", () => {
  let now = 1_000_000;
  const clock = mock.method(performance, "now", () => now);
  try {
    const { listener, send, decodes } = fixture();
    const internal = listener as unknown as { socket: unknown; handleDatagram(packet: Buffer, sender: unknown): void };
    internal.handleDatagram(status("A", 7_074_000), { address: "127.0.0.1", port: 2238, family: "IPv4", size: 0 });
    const callbacks: ((error: Error | null) => void)[] = [];
    internal.socket = { send: (_packet: Buffer, _port: number, _address: string, callback: (error: Error | null) => void) => callbacks.push(callback) };
    const errors: Error[] = [];
    listener.onError(error => errors.push(error));
    listener.requestStatus("A");
    send(decode("A", false)); assert.equal(decodes.length, 0);
    now += 15_000; listener.requestStatus("A");
    callbacks[0](new Error("earlier Replay failed late"));
    send(decode("A", false)); assert.equal(decodes.length, 0); // newer window survives
    send(decode("A")); assert.equal(decodes.length, 1);
    callbacks[1](new Error("current Replay failed"));
    send(decode("A", false)); assert.equal(decodes.length, 2);
    assert.equal(listener.getStats().A.decodesPerMinute, 2);
    assert.equal(errors.length, 2);
  } finally { clock.mock.restore(); }
});

test("a synchronous Replay send throw rolls back its suppression window", () => {
  const { listener, send, decodes } = fixture();
  const internal = listener as unknown as { socket: unknown; handleDatagram(packet: Buffer, sender: unknown): void };
  internal.handleDatagram(status("A", 7_074_000), { address: "127.0.0.1", port: 2238, family: "IPv4", size: 0 });
  const error = new Error("Replay send threw");
  internal.socket = { send: () => { throw error; } };
  assert.throws(() => listener.requestStatus("A"), value => value === error);
  send(decode("A", false)); assert.equal(decodes.length, 1);
  assert.equal(listener.getStats().A.decodesPerMinute, 1);
});
