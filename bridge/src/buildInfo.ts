/**
 * Build-time facts about this bridge: its version and whether it is running
 * as the self-contained package (scripts/build-package.mjs).
 *
 * The package build injects both through esbuild `define`. A plain `tsc`
 * build has neither, so the version is read from bridge/package.json, which
 * sits one level above dist/.
 */

import fs from "fs";
import { fileURLToPath } from "url";

declare const __BRIDGE_VERSION__: string | undefined;
declare const __BRIDGE_PACKAGED__: boolean | undefined;

function readPackageVersion(): string {
  try {
    const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      version?: unknown;
    };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/** bridge/package.json "version": the one version the bridge reports. */
export const BRIDGE_VERSION: string =
  typeof __BRIDGE_VERSION__ === "string"
    ? __BRIDGE_VERSION__
    : readPackageVersion();

/**
 * True inside the single-executable package. On-disk files the package
 * ships (frontend-dist/) then live beside the executable, not beside dist/.
 */
export const IS_PACKAGED: boolean =
  typeof __BRIDGE_PACKAGED__ === "boolean" && __BRIDGE_PACKAGED__;
