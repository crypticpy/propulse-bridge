/**
 * Keeps serialport's reads moving on Node 26.4 and newer (Linux and macOS).
 *
 * @serialport/bindings-cpp 13 waits for data with a native poller whose
 * callback runs JavaScript straight from libuv, outside a callback scope. Its
 * "readable" event resolves the promise the next read awaits, but nothing
 * drains the microtask queue after that callback, so the read only resumes
 * when some other event comes through the event loop. Node up to 26.3.1
 * happened to drain it anyway; 26.4.0 and newer do not. A radio's reply then
 * sits unread until the next timer or port event, the 2 s probe times out,
 * and the bridge reports no radio (measured with fixtures/pty-radio.py on
 * Node 26.4.0 and 26.12.1, Linux).
 *
 * After every poller event this schedules an empty immediate: Node runs
 * immediates inside a callback scope, so the queued read continues in the
 * same turn of the event loop. Windows reads do not use the poller.
 *
 * Import this module for its side effect from every module that opens a
 * serial port, before a port is opened.
 */
import { Poller } from "@serialport/bindings-cpp/dist/poller.js";

const PATCHED = Symbol.for("propulse.serialportPollerDrain");

type PatchablePrototype = typeof Poller.prototype & {
  [PATCHED]?: true;
};

const proto = Poller.prototype as PatchablePrototype;

if (!proto[PATCHED]) {
  const emit = proto.emit;
  const drain = () => undefined;
  proto.emit = function emitThenDrain(
    this: Poller,
    event: string | symbol,
    ...args: unknown[]
  ): boolean {
    const handled = emit.call(this, event, ...args);
    setImmediate(drain);
    return handled;
  };
  proto[PATCHED] = true;
}
