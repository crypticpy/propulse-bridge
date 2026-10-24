/**
 * #4031: the DX cluster client's node failover, login and spot lines.
 *
 * The socket is the boundary: Socket.prototype.connect and write are
 * replaced, so nothing leaves the machine, and the test plays the node by
 * emitting "data" and "close" on the socket the client made. Timers are
 * node:test's mock timers.
 */

import assert from "node:assert/strict";
import { Socket } from "node:net";
import test, { mock } from "node:test";
import {
  DXClusterClient,
  LOGIN_WAIT_MS,
  WELL_KNOWN_NODES,
  parseSpotLine,
} from "./cluster.js";
import type { ClusterSpot, ClusterStatus } from "./types.js";

interface Harness {
  client: DXClusterClient;
  /** Every connect, in order, as "host:port". */
  connects: string[];
  /** The socket of each connect, in the same order. */
  sockets: Socket[];
  written: string[];
  spots: ClusterSpot[];
  statuses: ClusterStatus[];
  done: () => void;
}

function harness(
  fallbacks: { host: string; port: number }[] = [
    { host: "ve7cc.net", port: 23 },
  ],
): Harness {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const connects: string[] = [];
  const sockets: Socket[] = [];
  const written: string[] = [];
  const connect = mock.method(
    Socket.prototype,
    "connect",
    function (this: Socket, port: number, host: string) {
      connects.push(`${host}:${port}`);
      sockets.push(this);
      return this;
    },
  );
  const write = mock.method(
    Socket.prototype,
    "write",
    function (this: Socket, data: string) {
      written.push(data);
      return true;
    },
  );
  const client = new DXClusterClient({
    host: "hrd.wa9pie.net",
    port: 8000,
    fallbacks,
    callsign: "N0CALL",
  });
  const spots: ClusterSpot[] = [];
  const statuses: ClusterStatus[] = [];
  client.onSpot((spot) => spots.push(spot));
  client.onStatus((status) => statuses.push(status));
  return {
    client,
    connects,
    sockets,
    written,
    spots,
    statuses,
    done: () => {
      client.disconnect();
      connect.mock.restore();
      write.mock.restore();
      mock.timers.reset();
    },
  };
}

/** The node drops the session (or refuses the connect). */
function drop(h: Harness): void {
  const socket = h.sockets.at(-1);
  assert.ok(socket, "no socket to drop");
  socket.emit("close", false);
}

const SPOT =
  "DX de LA6RJA:    18100.0  PP7GB        FT8 JO38fm -> HI20dj           1015Z";

test("offers the collector's two telnet nodes first, then only nodes that answered a probe", () => {
  // Probe of 2026-10-10: dxc.ve7cc.net:7300 and dx.k3lr.com:7300 timed out,
  // spider.ham-radio.ch did not resolve, and dxc.ve7cc.net is VE7CC's
  // ve7cc.net under another name.
  assert.deepEqual(
    WELL_KNOWN_NODES.map((node) => `${node.host}:${node.port}`),
    [
      "hrd.wa9pie.net:8000",
      "ve7cc.net:23",
      "dxc.nc7j.com:7373",
      "dx.k3lr.com:23",
    ],
  );
});

test("sends the call to a node that never prompts, once", () => {
  const h = harness();
  try {
    h.client.connect();
    drop(h);
    mock.timers.tick(1_000);
    // VE7CC accepts and sends nothing at all.
    const socket = h.sockets[1];
    socket.emit("connect");
    mock.timers.tick(LOGIN_WAIT_MS - 1);
    assert.deepEqual(h.written, []);
    mock.timers.tick(1);
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
    socket.emit("data", `${SPOT}\r\n`);
    assert.equal(h.client.getStatus().connected, true);
    mock.timers.tick(LOGIN_WAIT_MS * 2);
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
  } finally {
    h.done();
  }
});

test("a node that prompts is sent the call on its prompt, not again when the wait runs out", () => {
  const h = harness();
  try {
    h.client.connect();
    const socket = h.sockets[0];
    socket.emit("connect");
    socket.emit("data", "login: ");
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
    mock.timers.tick(LOGIN_WAIT_MS * 2);
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
  } finally {
    h.done();
  }
});

test("a session that drops before the wait runs out sends nothing to the next node early", () => {
  const h = harness();
  try {
    h.client.connect();
    h.sockets[0].emit("connect");
    mock.timers.tick(LOGIN_WAIT_MS - 2_000);
    drop(h);
    mock.timers.tick(1_000);
    // The next node's socket is open but not yet connected when the first
    // session's wait would have run out.
    assert.equal(h.sockets.length, 2);
    mock.timers.tick(1_500);
    assert.deepEqual(h.written, []);
  } finally {
    h.done();
  }
});

test("fails over to the next node when the first drops, then goes round to the first", () => {
  const h = harness();
  try {
    h.client.connect();
    assert.deepEqual(h.connects, ["hrd.wa9pie.net:8000"]);
    assert.equal(h.client.getStatus().node, "hrd.wa9pie.net:8000");

    drop(h);
    assert.equal(h.connects.length, 1);
    mock.timers.tick(1_000);
    assert.deepEqual(h.connects, ["hrd.wa9pie.net:8000", "ve7cc.net:23"]);
    assert.equal(h.client.getStatus().node, "ve7cc.net:23");

    // The backup refuses too: round to the primary, backing off from here.
    drop(h);
    mock.timers.tick(999);
    assert.equal(h.connects.length, 2);
    mock.timers.tick(1);
    assert.deepEqual(h.connects.slice(2), ["hrd.wa9pie.net:8000"]);
    drop(h);
    mock.timers.tick(1_000);
    assert.deepEqual(h.connects.slice(3), ["ve7cc.net:23"]);
    drop(h);
    mock.timers.tick(1_999);
    assert.equal(h.connects.length, 4);
    mock.timers.tick(1);
    assert.deepEqual(h.connects.slice(4), ["hrd.wa9pie.net:8000"]);
  } finally {
    h.done();
  }
});

test("a node that lets the client in resets the backoff", () => {
  const h = harness();
  try {
    h.client.connect();
    drop(h);
    mock.timers.tick(1_000);
    drop(h);
    mock.timers.tick(1_000);
    drop(h);
    mock.timers.tick(1_000);
    // Now on the backup, a round in: it logs in and delivers, then drops.
    assert.equal(h.connects.at(-1), "ve7cc.net:23");
    h.sockets.at(-1)!.emit("data", `${SPOT}\r\n`);
    assert.equal(h.client.getStatus().connected, true);
    drop(h);
    mock.timers.tick(1_000);
    assert.equal(h.connects.at(-1), "hrd.wa9pie.net:8000");
    assert.equal(h.connects.length, 5);
  } finally {
    h.done();
  }
});

test("with one node it reconnects to that node", () => {
  const h = harness([]);
  try {
    h.client.connect();
    drop(h);
    mock.timers.tick(1_000);
    assert.deepEqual(h.connects, [
      "hrd.wa9pie.net:8000",
      "hrd.wa9pie.net:8000",
    ]);
  } finally {
    h.done();
  }
});

test("logs in on a prompt that has no line end, once", () => {
  const h = harness();
  try {
    h.client.connect();
    const socket = h.sockets[0];
    // A banner ahead of the prompt is not a login.
    socket.emit("data", "Welcome to WA9PIE-2, Hello\r\n");
    socket.emit("data", "login: ");
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
    socket.emit("data", "\r\n");
    assert.deepEqual(h.written, ["N0CALL\r\n"]);

    // AR-Cluster's prompt (K3LR) on the next node.
    drop(h);
    mock.timers.tick(1_000);
    h.sockets[1].emit("data", "Please enter your call: ");
    assert.deepEqual(h.written, ["N0CALL\r\n", "N0CALL\r\n"]);
  } finally {
    h.done();
  }
});

test("a spot line completes the login even without a greeting it knows", () => {
  const h = harness();
  try {
    h.client.connect();
    const socket = h.sockets[0];
    socket.emit("data", "login: ");
    // A banner none of the greeting words cover.
    socket.emit("data", "\r\nWA9PIE-2 node ready >\r\n");
    assert.equal(h.client.getStatus().connected, false);
    socket.emit("data", `${SPOT}\r\n`);
    assert.equal(h.client.getStatus().connected, true);
    assert.equal(h.spots.length, 1);
    assert.equal(h.spots[0].dx, "PP7GB");
    assert.deepEqual(h.statuses.at(-1), {
      connected: true,
      node: "hrd.wa9pie.net:8000",
      spotsReceived: 0,
      lastSpotTime: undefined,
    });
    assert.equal(h.client.getStatus().spotsReceived, 1);
  } finally {
    h.done();
  }
});

test("reads a spotter SSID, an empty comment and the token a node adds after the time", () => {
  const ssid = parseSpotLine(
    "DX de W3LPL-2:    7012.5  K1ABC                                       1015Z",
  );
  assert.ok(ssid);
  assert.equal(ssid.spotter, "W3LPL-2");
  assert.equal(ssid.dx, "K1ABC");
  assert.equal(ssid.comment, "");
  assert.equal(ssid.band, "40m");

  const grid = parseSpotLine(
    "DX de CT7BOD:    21250.0  JE1LET       CQ Good signal                 1015Z IM58",
  );
  assert.ok(grid);
  assert.equal(grid.comment, "CQ Good signal");

  const state = parseSpotLine(
    "DX de K3LR:      14195.0  VP8PJ        tnx QSO 59 in PA               1015Z PA",
  );
  assert.ok(state);
  assert.equal(state.dx, "VP8PJ");

  const skimmer = parseSpotLine(
    "DX de DL8LAS-#:  14025.0  PA3GRM       CW 12 dB 22 WPM CQ             1015Z",
  );
  assert.ok(skimmer);
  assert.equal(skimmer.spotter, "DL8LAS-#");

  // A time at the end of the comment is not the spot's time.
  const late = parseSpotLine(
    "DX de LA6RJA:    18100.0  PP7GB        QRT at 1012Z                   1015Z",
  );
  assert.ok(late);
  assert.equal(late.comment, "QRT at 1012Z");
});

test("reads WA9PIE's spot lines, which end in two BEL bytes after the time (#4546)", () => {
  // Bytes as WA9PIE's DXSpider sent them on 2026-10-15
  // (collector/src/collectors/__fixtures__/wa9pie_dxspider8000_2026-10-15T015755Z.txt,
  // sha256 8d5eaad06c3e55084940ec4cdc091071ed39bd34bdd9ca656bebed1a2f1f06d2),
  // split across two reads between the bells.
  const h = harness();
  try {
    h.client.connect();
    const socket = h.sockets[0];
    socket.emit("connect");
    socket.emit("data", "login: ");
    socket.emit(
      "data",
      "DX de VU2TUM:    14036.0  HK3ZZ        CW 569 in Gurgaon India ML88LJ 0202Z\x07",
    );
    socket.emit(
      "data",
      "\x07\r\nDX de PQ5TA:      7074.0  PQ5TA        PYFF-0951                      0158Z\x07\x07\r\n",
    );
    assert.deepEqual(
      h.spots.map((spot) => [spot.spotter, spot.dx, spot.band, spot.comment]),
      [
        ["VU2TUM", "HK3ZZ", "20m", "CW 569 in Gurgaon India ML88LJ"],
        ["PQ5TA", "PQ5TA", "40m", "PYFF-0951"],
      ],
    );
    assert.equal(h.client.getStatus().connected, true);
  } finally {
    h.done();
  }
});

test("reads spot lines through telnet commands, a character split across reads, Latin-1 and an embedded CR (#4546 r1)", () => {
  const h = harness();
  try {
    h.client.connect();
    const socket = h.sockets[0];
    socket.emit("connect");
    // IAC WILL ECHO, then the prompt and IAC GA.
    socket.emit(
      "data",
      Buffer.concat([
        Buffer.from([0xff, 0xfb, 0x01]),
        Buffer.from("login: "),
        Buffer.from([0xff, 0xf9]),
      ]),
    );
    assert.deepEqual(h.written, ["N0CALL\r\n"]);
    const cafe = Buffer.from(
      "DX de F5ABC:     14074.0  PP7GB        café FT8                       1015Z\r\n",
      "utf8",
    );
    const split = cafe.indexOf(0xc3) + 1;
    socket.emit("data", cafe.subarray(0, split));
    socket.emit("data", cafe.subarray(split));
    socket.emit(
      "data",
      Buffer.concat([
        Buffer.from("DX de F6XYZ:     14074.0  PP8GB        caf", "latin1"),
        Buffer.from([0xe9, 0x20, 0x46, 0x54, 0x38]),
        Buffer.from("                       1015Z", "latin1"),
        Buffer.from([0xff, 0xef, 0x0d, 0x0a]),
        Buffer.from(
          "DX de VU2TUM:    14036.0  W1AW\rCW                                   1015Z\r\n",
        ),
      ]),
    );
    assert.deepEqual(
      h.spots.map((spot) => [spot.spotter, spot.dx, spot.comment]),
      [
        ["F5ABC", "PP7GB", "café FT8"],
        ["F6XYZ", "PP8GB", "café FT8"],
        ["VU2TUM", "W1AW", "CW"],
      ],
    );
  } finally {
    h.done();
  }
});
