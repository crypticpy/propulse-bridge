/**
 * Origin policy for the rig-control WebSocket (#5647): which pages may open
 * it. The end-to-end refusal against the real server is in
 * wsOrigin.node-test.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkUpgrade,
  createConnectionGate,
  isAllowedOrigin,
  parseAllowedOrigins,
  type OriginPolicy,
} from "./originGuard.js";

const policy: OriginPolicy = {
  staticPort: 3173,
  staticHost: "127.0.0.1",
  wsHost: "127.0.0.1",
  extraOrigins: new Set(),
};

test("the ProPulse app origins are allowed", () => {
  for (const origin of [
    "https://propulse.cloud",
    "https://propulse.vercel.app",
    "http://127.0.0.1:3173",
    "http://localhost:3173",
    "http://propulse.local:3173",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://[::1]:5173",
    "http://localhost:5200",
    "http://localhost:5399",
  ]) {
    assert.equal(isAllowedOrigin(origin, policy), true, origin);
  }
});

test("other origins are refused", () => {
  for (const origin of [
    undefined,
    "",
    "null",
    "https://evil.example",
    "http://evil.example:3173",
    "https://propulse.cloud.evil.example",
    "https://evil.propulse.cloud",
    "http://propulse.cloud",
    "https://propulse.app",
    "https://localhost:5173",
    "http://localhost:8080",
    "http://localhost:5400",
    "http://localhost:5199",
    "http://evil.example:5173",
    "file://",
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
  ]) {
    assert.equal(isAllowedOrigin(origin, policy), false, String(origin));
  }
});

test("BRIDGE_ALLOWED_ORIGINS adds origins, normalized, and reports bad entries", () => {
  const { origins, invalid } = parseAllowedOrigins(
    " https://Shack.Example.org:443/ , chrome-extension://ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP,not a url,,",
  );
  assert.deepEqual([...origins].sort(), [
    "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
    "https://shack.example.org",
  ]);
  assert.deepEqual(invalid, ["not a url"]);
  const withExtra = { ...policy, extraOrigins: origins };
  assert.equal(isAllowedOrigin("https://shack.example.org", withExtra), true);
  assert.equal(
    isAllowedOrigin(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop",
      withExtra,
    ),
    true,
  );
  assert.equal(isAllowedOrigin("https://other.example.org", withExtra), false);
});

test("a rebinding Host is refused even with an allowed Origin", () => {
  assert.deepEqual(
    checkUpgrade(
      { headers: { host: "127.0.0.1:9867", origin: "http://localhost:5173" } },
      policy,
    ),
    { ok: true },
  );
  assert.deepEqual(
    checkUpgrade(
      {
        headers: { host: "evil.example:9867", origin: "http://localhost:5173" },
      },
      policy,
    ),
    { ok: false, reason: "Host not allowed" },
  );
  assert.deepEqual(
    checkUpgrade({ headers: { host: "127.0.0.1:9867" } }, policy),
    { ok: false, reason: "Origin not allowed" },
  );
});

test("a refused connection closes with 1008 and logs each Origin once", () => {
  const warnings: Record<string, unknown>[] = [];
  const gate = createConnectionGate(policy, (_m, data) => warnings.push(data));
  const closes: [number, string][] = [];
  const socket = {
    close: (code: number, reason: string) => closes.push([code, reason]),
  };
  const evil = {
    headers: { host: "127.0.0.1:9867", origin: "https://evil.example" },
  };

  assert.equal(gate(socket, evil), false);
  assert.equal(gate(socket, evil), false);
  assert.equal(
    gate(socket, {
      headers: { host: "127.0.0.1:9867", origin: "http://localhost:5173" },
    }),
    true,
  );
  assert.deepEqual(closes, [
    [1008, "Origin not allowed"],
    [1008, "Origin not allowed"],
  ]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].origin, "https://evil.example");
});
