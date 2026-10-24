/**
 * The codesign commands for the macOS bridge package (#5564).
 *
 * With no identity (forks, local builds, a release run without the signing
 * secrets) the executable gets the same ad-hoc signature as before: arm64
 * macOS refuses to run an unsigned binary, and `node --build-sea` breaks the
 * node binary's own signature.
 *
 * With a Developer ID identity, both Mach-O files are signed for
 * notarization: hardened runtime and a secure timestamp. serialport.node goes
 * first and is signed by the same identity, so the hardened runtime's library
 * validation (same Team ID) accepts it without disable-library-validation.
 * Only the executable carries entitlements; V8 needs JIT pages.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

export const ENTITLEMENTS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "macos-entitlements.plist",
);

/**
 * Signing settings from the environment. An empty value counts as unset:
 * GitHub passes a missing secret as "".
 */
export function signingFromEnv(env = process.env) {
  const identity = (env.MACOS_SIGN_IDENTITY ?? "").trim();
  const keychain = (env.MACOS_SIGN_KEYCHAIN ?? "").trim();
  return identity
    ? { identity, keychain: keychain || undefined }
    : { identity: undefined, keychain: undefined };
}

/**
 * The argv lists to run `codesign` with, in order.
 *
 * @param {{ exePath: string, nativePath: string, identity?: string,
 *   keychain?: string, entitlements?: string }} options
 * @returns {string[][]}
 */
export function codesignCommands({
  exePath,
  nativePath,
  identity,
  keychain,
  entitlements = ENTITLEMENTS,
}) {
  if (!identity) return [["--sign", "-", "--force", exePath]];
  const signed = (file, extra) => [
    "--sign",
    identity,
    "--force",
    "--options",
    "runtime",
    "--timestamp",
    ...(keychain ? ["--keychain", keychain] : []),
    ...extra,
    file,
  ];
  return [
    signed(nativePath, []),
    signed(exePath, ["--entitlements", entitlements]),
  ];
}
