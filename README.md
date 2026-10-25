# ProPulse Bridge

The ProPulse Bridge runs on the computer your radio is plugged into. It lets
the [ProPulse](https://propulse.vercel.app) web app tune your radio, change
mode and band, run the antenna tuner, read a rotator, and talk to WSJT-X and
DX clusters. It listens only on this computer (`ws://127.0.0.1:9867`).

## Download

Get the file for your computer from [Releases](../../releases/latest),
unpack it, and run `propulse-bridge` (`propulse-bridge.exe` on Windows) from
that folder. Nothing else needs installing: Node.js is built in. Keep
`serialport.node` in the same folder; the bridge uses it to reach radios over
USB. `README.txt` in the download lists the settings.

| Computer                                      | File                                 |
| --------------------------------------------- | ------------------------------------ |
| Windows (64-bit)                              | `propulse-bridge-windows-x64.zip`    |
| Mac with Apple silicon                        | `propulse-bridge-macos-arm64.tar.gz` |
| Mac with Intel                                | `propulse-bridge-macos-x64.tar.gz`   |
| Linux (64-bit PC)                             | `propulse-bridge-linux-x64.tar.gz`   |
| Linux (ARM, e.g. Raspberry Pi 4/5, 64-bit OS) | `propulse-bridge-linux-arm64.tar.gz` |

The downloads are not yet signed, so the first run needs one extra step:

- **Windows:** SmartScreen says "Windows protected your PC". Choose
  "More info", then "Run anyway".
- **Mac:** macOS blocks the bridge because Apple cannot check it. Open
  Terminal in the unpacked folder and run this once, then start the bridge:

  ```sh
  xattr -dr com.apple.quarantine .
  ./propulse-bridge
  ```

  Or, after the first block, open System Settings → Privacy & Security
  and choose "Open Anyway". The bridge may then be blocked a second time
  for `serialport.node`; allow that too.

Hamlib radios (most non-Icom rigs) also need
[Hamlib](https://hamlib.github.io/) installed; Icom radios on USB work
without it.

Only ProPulse web pages may connect: the bridge refuses any other site open in
your browser. To use ProPulse from another address, such as your own build,
list it in `BRIDGE_ALLOWED_ORIGINS`, comma separated
(`BRIDGE_ALLOWED_ORIGINS=https://shack.example.org`).

## Radios

- **Icom** radios with CI-V over USB are driven directly (tested on an
  IC-7300MK2).
- **Kenwood, Yaesu and Elecraft** radios found on USB are offered in setup and
  driven through Hamlib's `rigctld`, which the bridge can start for you.
- **Flrig** and an existing **rigctld** are used when they are running.

## Source

This repository is the complete source of every release. The bridge is in
`bridge/`. The `api/`, `src/lib/` and `collector/src/lib/` folders are the
web app's `/api` code that the bridge serves locally, and are built into it.

To build it yourself you need Node.js 25.5 or newer:

```bash
npm ci
cd bridge
npm ci
npm test               # build and run the bridge's tests
npm run package        # self-contained executable in bridge/package-out/
```

The code is developed in the main ProPulse repository and copied here with
each release (`SOURCE.txt` names the commit), so pull requests here cannot be
merged directly. Please report problems in [Issues](../../issues).

## License

[GNU Affero General Public License v3.0 only](LICENSE).
