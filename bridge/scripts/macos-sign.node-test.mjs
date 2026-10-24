/**
 * The macOS package's codesign commands (#5564): ad-hoc with no identity,
 * Developer ID with hardened runtime, timestamp and entitlements with one.
 *
 *   node --test scripts/macos-sign.node-test.mjs    (in bridge/; part of npm test)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  ENTITLEMENTS,
  codesignCommands,
  signingFromEnv,
} from "./macos-sign.mjs";

const exePath = "/out/propulse-bridge";
const nativePath = "/out/serialport.node";
const identity = "Developer ID Application: Example (ABCDE12345)";

test("no identity keeps the ad-hoc signature on the executable only", () => {
  assert.deepEqual(codesignCommands({ exePath, nativePath }), [
    ["--sign", "-", "--force", exePath],
  ]);
});

test("an unset or empty secret means no identity", () => {
  assert.deepEqual(signingFromEnv({}), {
    identity: undefined,
    keychain: undefined,
  });
  assert.deepEqual(
    signingFromEnv({ MACOS_SIGN_IDENTITY: "", MACOS_SIGN_KEYCHAIN: "/k" }),
    { identity: undefined, keychain: undefined },
  );
  assert.deepEqual(
    codesignCommands({ exePath, nativePath, ...signingFromEnv({}) }),
    [["--sign", "-", "--force", exePath]],
  );
});

test("an identity signs serialport.node, then the executable, for notarization", () => {
  const keychain = "/tmp/signing.keychain-db";
  const commands = codesignCommands({
    exePath,
    nativePath,
    ...signingFromEnv({
      MACOS_SIGN_IDENTITY: ` ${identity} `,
      MACOS_SIGN_KEYCHAIN: keychain,
    }),
  });
  const common = [
    "--sign",
    identity,
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    "--keychain",
    keychain,
  ];
  assert.deepEqual(commands, [
    [...common, nativePath],
    [...common, "--entitlements", ENTITLEMENTS, exePath],
  ]);
});

test("the keychain is optional", () => {
  const [native, exe] = codesignCommands({ exePath, nativePath, identity });
  assert.ok(!native.includes("--keychain"));
  assert.ok(!exe.includes("--keychain"));
  assert.equal(exe.at(-1), exePath);
});

test("the entitlements allow V8's JIT and nothing broader", () => {
  const plist = fs.readFileSync(ENTITLEMENTS, "utf8");
  const keys = [...plist.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]);
  assert.deepEqual(keys, [
    "com.apple.security.cs.allow-jit",
    "com.apple.security.cs.allow-unsigned-executable-memory",
  ]);
});
