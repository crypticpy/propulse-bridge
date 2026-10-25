# ProPulse Bridge

WebSocket server for CAT control, multi-operator synchronization, and external integrations.

## Overview

The ProPulse Bridge is a local WebSocket server that acts as a communication layer between the ProPulse web application and external systems:

- **CAT Control**: Interface with radio transceivers via Hamlib or direct serial connections
- **Multi-Operator Sync**: Coordinate multiple operators during contest operations
- **External Integrations**: Connect to external logging software, cluster clients, and other ham radio tools

## Installation

```bash
cd bridge
npm install
```

## Running

### Development Mode

Compile and start the bridge:

```bash
npm run dev
```

This needs only the bridge's own `npm install`. The `/api/*` handlers it serves are bundled by `npm run build`, which uses the root project's dependencies; without them the bridge runs with `/api/*` off.

### Production Mode

Build and run the compiled JavaScript:

```bash
npm run build
npm start
```

### From Root Project

The bridge can also be started from the root ProPulse project:

```bash
npm run bridge        # Development mode
npm run bridge:build  # Build for production
```

### Self-contained package (no Node needed)

`npm run package` builds a single executable for this machine's OS and CPU
in `package-out/propulse-bridge-<os>-<arch>/`: `propulse-bridge`, the
`serialport.node` it loads from its own folder, and a `README.txt`. It needs
`npm ci` at the repo root (esbuild) and Node 25.5 or newer for
`node --build-sea`; if the running node is older, point `BRIDGE_SEA_NODE` at
a newer one. That node becomes the runtime inside the executable.

`npm run test:package` builds the package and runs it from a temp folder
(`scripts/package.node-test.mjs`): welcome version, serialport, `/api`
routes and the missing-`serialport.node` failure.

### Releases

Downloads ship from the public repo
[crypticpy/propulse-bridge](https://github.com/crypticpy/propulse-bridge),
which holds the bridge's source and the `/api` code bundled into it. Nothing
there is edited by hand: `scripts/bridge-public.mjs` assembles the tree, and
`.github/workflows/bridge-publish.yml` checks and publishes it.

- Run **Bridge Publish** by hand for a dry run: it builds and tests the bridge
  from the assembled tree alone and uploads the tree for review.
- Tag `bridge-vX.Y.Z` on main (matching `version` here) to publish: the tree
  becomes one commit plus tag `vX.Y.Z` in the public repo, whose Release
  workflow builds and tests the Windows, macOS and Linux downloads from that
  source and attaches them to a GitHub Release.

## Configuration

Configuration is done via environment variables:

| Variable       | Default     | Description                                      |
| -------------- | ----------- | ------------------------------------------------ |
| `BRIDGE_PORT`  | `9867`      | WebSocket server port                            |
| `BRIDGE_HOST`  | `127.0.0.1` | Bind address (localhost only)                    |
| `BRIDGE_ROTOR` | _(unset)_   | Unset: detect a rotctld. `1`: always on. `0`: off |
| `ROTCTLD_HOST` | `127.0.0.1` | rotctld host                                     |
| `ROTCTLD_PORT` | `4533`      | rotctld port                                     |
| `BRIDGE_ALLOWED_ORIGINS` | _(unset)_ | Extra web page origins allowed to connect, comma separated |

With `BRIDGE_ROTOR` unset the bridge looks for a rotator at
`ROTCTLD_HOST:ROTCTLD_PORT` (or the endpoint a client set with
`rotor.configure`, kept in `$BRIDGE_DATA_DIR/rotor.json`) and drives it only
after `\dump_caps` answers as a rotator, so a rig daemon on 4533 (WFView) is
never polled or moved. `BRIDGE_ROTOR=1` skips the identity check, `0` turns
rotor control off and drops the `rotor` capability. Rotator commands are
refused while PTT is keyed.

Example:

```bash
BRIDGE_PORT=9868 npm run dev
BRIDGE_ROTOR=0 npm run dev      # no rotator, not even a probe
```

### Radio CAT port

The Hamlib radio backend defaults to `127.0.0.1:4532`, the
[rigctld default](https://hamlib.sourceforge.net/html/rigctld.1.html).
The separate rotator backend keeps `4533`. Configure a different radio port in
the app's CAT settings or radio setup wizard; a WFView listener on `4533` remains
supported by explicitly selecting that port.

Settings version 37 migrates the old radio default `4533` to `4532` and preserves
other custom ports. Older saved settings did not record whether `4533` was chosen
explicitly, so existing WFView users on that port must select `4533` again once.
Subsequent reloads retain that choice. The bridge uses the configured port and
does not probe the rotator port as a radio fallback.

### Flrig

When no rigctld answers, the bridge tries Flrig's XML-RPC server on
`127.0.0.1:12345`. It reads frequency, mode, VFO A/B and PTT, and sets
frequency, mode, VFO and PTT. PTT goes through the same safety lockout and
timeout as the other backends. For PTT to key the radio, turn on PTT via CAT in
Flrig's configuration. Checked against Flrig 2.0.0
(`bridge/src/fixtures/flrig-2.0-ic7300-sim.json`).

### Finding radios on USB

`devices:scan` answers in two parts. `devices:scan:result` lists the Icom radios
(CI-V). `devices:scan:cat` follows with the Kenwood, Elecraft and Yaesu radios
found on the other USB serial ports (`bridge/src/catProbe.ts`, #5012). Only
the serial chips those radios and their cables use are probed (FTDI, Silicon
Labs, Prolific, WCH), with DTR and RTS low; an Arduino or a GPS is never
opened. Ports already in use are skipped: an Icom's, and the radio port of the
rigctld the bridge runs (#5280). A rigctld you run yourself holds a port the
bridge cannot know, so stop it before scanning or pick the radio by hand:

```json
{ "catRadios": [{ "port": "/dev/ttyUSB0", "family": "yaesu", "model": "FT-991A", "hamlibModel": 1035, "baud": 38400 }] }
```

The probe tries 38400, 9600, 4800, 19200, 57600 and 115200 baud and sends only
questions that read: `ID;`, then `OM;` and `K2;` when the ID is 017 (Elecraft
answers the TS-570's ID). It drops DTR and RTS on open, so a radio set up for
RTS or DTR keying does not transmit. Ports an Icom answered on, their sibling
ports (same USB serial number) and the port of the connected radio are skipped.
`hamlibModel` is the model to start rigctld with.

## Security

**The bridge server ONLY binds to localhost (127.0.0.1).**

This is a deliberate security constraint:

- No remote connections are accepted
- The server cannot be configured to bind to external interfaces
- All communication stays on the local machine

This design ensures that:

1. CAT control commands cannot be issued remotely
2. Contest data cannot be intercepted over the network
3. The bridge cannot be used as an attack vector

Binding to localhost does not stop a web page in your own browser from
opening `ws://127.0.0.1:9867`, so the bridge also checks the `Origin` of every
WebSocket connection. It admits only ProPulse: `https://propulse.cloud`,
`https://propulse.vercel.app`, its own web app on `BRIDGE_STATIC_PORT`
(`http://127.0.0.1:3173`, `http://localhost:3173`), and the dev servers on
`localhost` ports 5173 and 5200-5399. Any other page, a connection with no
Origin, or a Host header that does not name this machine is closed with code
1008 and logged once. To run ProPulse from another address (a self-hosted
build, or the unpacked Chrome extension as `chrome-extension://<id>`), list it
in `BRIDGE_ALLOWED_ORIGINS`, e.g.
`BRIDGE_ALLOWED_ORIGINS=https://shack.example.org`. Scripts must send one of
these origins too.

If you need remote access (e.g., for multi-computer setups), use a secure tunnel:

```bash
# Example using SSH tunnel from remote machine
ssh -L 9867:127.0.0.1:9867 user@contest-pc
```

## Message Protocol

All messages use a JSON envelope format:

```typescript
interface MessageEnvelope {
  type: string; // Message type identifier
  id?: string; // Optional correlation ID
  ts: string; // ISO 8601 timestamp
  payload: unknown; // Message-specific data
}
```

### Example Messages

**Connecting:**

After connection, the server sends a welcome message:

```json
{
  "type": "bridge.welcome",
  "ts": "2024-01-15T12:00:00.000Z",
  "payload": {
    "clientId": "client_1705320000000_abc123",
    "serverVersion": "0.1.0",
    "capabilities": ["rig", "sync"]
  }
}
```

**Sending a message:**

```json
{
  "type": "rig.status",
  "id": "msg_001",
  "ts": "2024-01-15T12:00:01.000Z",
  "payload": {
    "connected": true,
    "frequency": 14074000,
    "mode": "USB"
  }
}
```

**Response (echo/ack):**

```json
{
  "type": "rig.status.ack",
  "id": "msg_001",
  "ts": "2024-01-15T12:00:01.100Z",
  "payload": {
    "received": true,
    "originalPayload": { ... }
  }
}
```

### Message Types

| Type                     | Direction        | Description                |
| ------------------------ | ---------------- | -------------------------- |
| `bridge.welcome`         | Server -> Client | Sent on connection         |
| `bridge.shutdown`        | Server -> Client | Server shutting down       |
| `rig.status`             | Bidirectional    | Current rig status         |
| `rig.update`             | Client -> Server | Request rig update         |
| `rig.set`                | Client -> Server | Set rig parameters         |
| `rig.bandChanged`        | Server -> Client | Radio settled on a new band |
| `rig.tune`               | Client -> Server | Start, or switch, the ATU   |

## Testing the Connection

Using websocat:

```bash
websocat --origin http://localhost:5173 ws://127.0.0.1:9867
```

Using Node.js:

```javascript
const WebSocket = require("ws");
// The bridge admits only ProPulse origins (see Security).
const ws = new WebSocket("ws://127.0.0.1:9867", {
  origin: "http://localhost:5173",
});

ws.on("open", () => {
  const msg = {
    type: "rig.status",
    ts: new Date().toISOString(),
    payload: { connected: false },
  };
  ws.send(JSON.stringify(msg));
});

ws.on("message", (data) => {
  console.log("Received:", JSON.parse(data.toString()));
});
```

## Logging

The server outputs structured JSON logs to stdout/stderr:

```json
{
  "timestamp": "2024-01-15T12:00:00.000Z",
  "level": "info",
  "message": "Client connected",
  "data": { "clientId": "client_...", "remoteAddress": "127.0.0.1" }
}
```

Log levels:

- `info`: Normal operational messages
- `warn`: Non-critical issues
- `error`: Errors requiring attention
- `debug`: Detailed debugging information

## Architecture

```
┌─────────────────┐     WebSocket      ┌─────────────────┐
│  ProPulse Web   │◄──────────────────►│  ProPulse       │
│  Application    │   localhost:9867   │  Bridge         │
└─────────────────┘                    └────────┬────────┘
                                                │
                                    ┌───────────┼───────────┐
                                    │           │           │
                                    ▼           ▼           ▼
                              ┌─────────┐ ┌─────────┐ ┌─────────┐
                              │ Hamlib  │ │ External│ │ Multi-Op│
                              │   CAT   │ │ Loggers │ │  Sync   │
                              └─────────┘ └─────────┘ └─────────┘
```

## License

Part of the ProPulse project.
