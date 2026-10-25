/**
 * Build the self-contained bridge for this machine's OS and CPU (#5059).
 *
 *   npm run package            (in bridge/)
 *
 * Output: bridge/package-out/propulse-bridge-<os>-<arch>/
 *   propulse-bridge[.exe]   Node single executable application (SEA)
 *   serialport.node         serialport's native binding (N-API prebuild)
 *   README.txt
 *
 * How it is put together:
 *   1. esbuild bundles src/server.ts, every npm dependency and the portable
 *      /api routes (api/_lib/portableRoutes.ts) into one ESM file.
 *      @serialport/bindings-cpp normally finds its .node through
 *      node-gyp-build's directory search, which cannot work inside a bundle;
 *      a plugin swaps that one module for a loader that dlopens
 *      serialport.node from the executable's own folder.
 *   2. `node --build-sea` turns the bundle into an executable. ESM as the
 *      SEA main ("mainFormat": "module") and --build-sea need Node 25.5 or
 *      newer; the build uses the running node if it can, otherwise the one
 *      named by BRIDGE_SEA_NODE. That node binary is the runtime that ships.
 *
 * Root workspace's esbuild is used (npm ci at the repo root first).
 */

import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { codesignCommands, signingFromEnv } from "./macos-sign.mjs";

const bridgeDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const repoRoot = path.resolve(bridgeDir, "..");
const pkg = JSON.parse(
  fs.readFileSync(path.join(bridgeDir, "package.json"), "utf8"),
);

/** serialport's prebuild for each target this package supports. */
const SERIALPORT_PREBUILDS = {
  "linux-x64": "linux-x64/@serialport+bindings-cpp.glibc.node",
  "linux-arm64": "linux-arm64/@serialport+bindings-cpp.armv8.glibc.node",
  "darwin-x64": "darwin-x64+arm64/@serialport+bindings-cpp.node",
  "darwin-arm64": "darwin-x64+arm64/@serialport+bindings-cpp.node",
  "win32-x64": "win32-x64/@serialport+bindings-cpp.node",
};
const OS_NAMES = { linux: "linux", darwin: "macos", win32: "windows" };

const target = `${process.platform}-${process.arch}`;
const prebuild = SERIALPORT_PREBUILDS[target];
if (!prebuild) {
  throw new Error(
    `No bridge package for ${target}; supported: ${Object.keys(SERIALPORT_PREBUILDS).join(", ")}`,
  );
}
const packageName = `propulse-bridge-${OS_NAMES[process.platform]}-${process.arch}`;
const exeName =
  process.platform === "win32" ? "propulse-bridge.exe" : "propulse-bridge";

const outRoot = path.join(bridgeDir, "package-out");
const workDir = path.join(outRoot, ".build", packageName);
const outDir = path.join(outRoot, packageName);
fs.rmSync(workDir, { recursive: true, force: true });
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// 1. Pick the node that builds (and becomes) the executable
// ---------------------------------------------------------------------------

function supportsBuildSea(nodeBin) {
  try {
    return execFileSync(nodeBin, ["--help"], { encoding: "utf8" }).includes(
      "--build-sea",
    );
  } catch {
    return false;
  }
}

const seaNode = process.env.BRIDGE_SEA_NODE || process.execPath;
if (!supportsBuildSea(seaNode)) {
  throw new Error(
    `${seaNode} (${execFileSync(seaNode, ["--version"], { encoding: "utf8" }).trim()}) has no --build-sea. ` +
      "Packaging needs Node >= 25.5 for an ESM single executable; set BRIDGE_SEA_NODE to such a node binary.",
  );
}
const seaNodeVersion = execFileSync(seaNode, ["--version"], {
  encoding: "utf8",
}).trim();

// ---------------------------------------------------------------------------
// 2. Bundle
// ---------------------------------------------------------------------------

const SERIALPORT_BINDINGS =
  /[\\/]@serialport[\\/]bindings-cpp[\\/]dist[\\/]serialport-bindings\.js$/;
let serialportLoaderUsed = false;

/** Replace node-gyp-build's lookup with a dlopen of ./serialport.node beside the executable. */
const serialportNativePlugin = {
  name: "serialport-native-beside-executable",
  setup(b) {
    b.onLoad({ filter: SERIALPORT_BINDINGS }, () => {
      serialportLoaderUsed = true;
      return {
        loader: "js",
        contents: `
import path from "node:path";
import { fileURLToPath } from "node:url";
// In a single executable, import.meta.url is the executable itself.
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "serialport.node");
const native = { exports: {} };
try {
  process.dlopen(native, file);
} catch (error) {
  throw new Error("serialport native binding could not be loaded from " + file + ": " + (error && error.message), { cause: error });
}
export const binding = native.exports;
`,
      };
    });
  },
};

const bundleFile = path.join(workDir, "propulse-bridge.mjs");
await build({
  stdin: {
    // Order matters only for the last line: server.ts starts listening when
    // it is evaluated, and /api routes load lazily on the first request.
    contents: `
import { setPortableRoutesImport } from "./apiMount.ts";
import "./server.ts";
setPortableRoutesImport(() => import("../../api/_lib/portableRoutes.ts"));
`,
    resolveDir: path.join(bridgeDir, "src"),
    sourcefile: "package-entry.mjs",
    loader: "js",
  },
  outfile: bundleFile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // CommonJS dependencies (ws, serialport) call require() for builtins.
  banner: {
    js: 'import { createRequire as __bridgeCreateRequire } from "node:module";\nconst require = __bridgeCreateRequire(import.meta.url);',
  },
  define: {
    __BRIDGE_VERSION__: JSON.stringify(pkg.version),
    __BRIDGE_PACKAGED__: "true",
  },
  // ws's optional native speedups: required inside try/catch, absent here.
  external: ["bufferutil", "utf-8-validate"],
  plugins: [serialportNativePlugin],
  logLevel: "warning",
});
if (!serialportLoaderUsed) {
  throw new Error(
    "serialport-bindings.js was not in the bundle; the native loader was never installed",
  );
}

// ---------------------------------------------------------------------------
// 3. Single executable
// ---------------------------------------------------------------------------

const exePath = path.join(outDir, exeName);
const seaConfig = path.join(workDir, "sea-config.json");
// The SEA blob records `main` exactly as written here, so it is relative and
// the build runs from workDir: an absolute path would put the builder's home
// folder inside every executable and make the output depend on the checkout.
fs.writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: path.basename(bundleFile),
      mainFormat: "module",
      output: exePath,
      disableExperimentalSEAWarning: true,
    },
    null,
    2,
  ),
);
execFileSync(seaNode, ["--build-sea", path.basename(seaConfig)], {
  cwd: workDir,
  stdio: "inherit",
});
fs.copyFileSync(
  path.join(
    bridgeDir,
    "node_modules",
    "@serialport",
    "bindings-cpp",
    "prebuilds",
    prebuild,
  ),
  path.join(outDir, "serialport.node"),
);

if (process.platform === "darwin") {
  // Injection invalidates the node binary's signature; arm64 macOS refuses
  // to run an unsigned binary. MACOS_SIGN_IDENTITY (and MACOS_SIGN_KEYCHAIN)
  // sign with a Developer ID for notarization; without them, ad-hoc.
  const signing = signingFromEnv();
  for (const args of codesignCommands({
    exePath,
    nativePath: path.join(outDir, "serialport.node"),
    ...signing,
  })) {
    execFileSync("codesign", args, { stdio: "inherit" });
  }
  console.log(
    signing.identity
      ? `Signed for notarization: ${signing.identity}`
      : "Ad-hoc signed (no MACOS_SIGN_IDENTITY)",
  );
}

const run = process.platform === "win32" ? `.\\${exeName}` : `./${exeName}`;
// The downloads are unsigned (#5565); signed macOS builds come with #5564.
const FIRST_RUN = {
  win32: `This download is not signed yet. If SmartScreen says "Windows protected
your PC", choose "More info", then "Run anyway".
`,
  darwin: `This download is not signed yet, so macOS blocks it the first time.
Run this once in this folder first:

  xattr -dr com.apple.quarantine .

Or, after the first block, open System Settings > Privacy & Security and
choose "Open Anyway", once for ${exeName} and once for serialport.node.
`,
};
const firstRun = FIRST_RUN[process.platform]
  ? `\n${FIRST_RUN[process.platform]}`
  : "";
fs.writeFileSync(
  path.join(outDir, "README.txt"),
  `ProPulse Bridge ${pkg.version} (${OS_NAMES[process.platform]} ${process.arch})
Runtime: Node.js ${seaNodeVersion}, built in. Nothing else to install.

Run it from this folder:

  ${run}
${firstRun}
Keep serialport.node in the same folder as ${exeName}; the bridge loads it
from there to talk to radios over USB serial.

The bridge listens on ws://127.0.0.1:9867 (localhost only). Settings, all
optional, are environment variables:

  BRIDGE_PORT          WebSocket port (default 9867)
  BRIDGE_HOST          127.0.0.1, localhost or ::1 (default 127.0.0.1)
  BRIDGE_STATIC_PORT   web app / local API port (default 3173)
  BRIDGE_STATIC_HOST   bind address for that port (default 127.0.0.1)
  BRIDGE_DATA_DIR      where settings are kept (default ~/.propulse)
  BRIDGE_ROTOR         unset: detect rotctld; 1: always on; 0: off
  ROTCTLD_HOST, ROTCTLD_PORT   rotctld address (default 127.0.0.1:4533)
  BRIDGE_ALLOWED_ORIGINS       extra web pages allowed to connect, comma
                               separated (e.g. https://shack.example.org)

The web app server on BRIDGE_STATIC_PORT starts only when a frontend-dist
folder (a built ProPulse web app) sits beside ${exeName}.

Hamlib (rigctld) is not included; install it separately to use Hamlib rigs.

License: AGPL-3.0-only.
`,
);

const size = (file) => fs.statSync(file).size;
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
console.log(
  `\nBuilt ${packageName} ${pkg.version} with Node ${seaNodeVersion}`,
);
console.log(`  ${path.relative(repoRoot, exePath)}  ${mb(size(exePath))}`);
console.log(
  `  serialport.node  ${mb(size(path.join(outDir, "serialport.node")))}`,
);
console.log(`  bundle (inside the executable)  ${mb(size(bundleFile))}`);
