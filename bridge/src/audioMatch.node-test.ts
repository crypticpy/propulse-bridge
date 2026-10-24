/**
 * The bridge finds the radio's own sound card (#5321).
 *
 * Seen on the owner's IC-7300MK2: `/sdr` Start Audio answered "No audio
 * input device was configured or matched to the radio", because Linux
 * devices were listed only through `pactl`, and the MK2's codec is a C-Media
 * "USB Audio Device", a name a USB headset dongle shares.
 *
 * Recorded on agent-vm (2026-10-22): `/proc/asound/cards`, the sysfs paths of
 * the MK2's serial interface and sound card, and their USB descriptor
 * strings. The VM's passthrough puts both devices on the root hub. The
 * real-host layout puts them behind the radio's own hub, as the kernel names
 * it (`1-3`, `1-3.1`, `1-3.2`), with the same descriptor strings.
 */
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AudioCapture,
  parseAlsaCards,
  platformInputArgs,
} from "./audioCapture.js";
import { resolveAudioDevice } from "./audioResolver.js";
import { findRadioSoundCard, pulseSourceFor } from "./usbTopology.js";

/** agent-vm `/proc/asound/cards`, IC-7300MK2 passed through. */
const VM_ASOUND_CARDS =
  " 0 [Device         ]: USB-Audio - USB Audio Device\n" +
  "                      C-Media Electronics Inc. USB Audio Device at usb-0000:04:00.0-2, full speed\n";

const MK2_SERIAL = {
  idVendor: "0c26",
  idProduct: "0052",
  manufacturer: "Icom Inc.",
  product: "IC-7300MK2",
};
const MK2_CODEC = {
  idVendor: "0d8c",
  idProduct: "0013",
  manufacturer: "C-Media Electronics Inc.",
  product: "USB Audio Device",
};

const ROOT_HUB = "devices/pci0000:00/0000:00:01.2/0000:04:00.0/usb1";

interface Layout {
  /** USB device dir (relative to the root hub) → descriptor files */
  usb: Record<string, Record<string, string>>;
  /** tty name → interface dir (relative to the root hub) */
  tty: Record<string, string>;
  /** card name → [card id, interface dir] */
  sound: Record<string, [string, string]>;
}

function fakeSysfs(t: test.TestContext, layout: Layout) {
  const root = mkdtempSync(path.join(os.tmpdir(), "sysfs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = path.join(root, ROOT_HUB);
  for (const [dir, files] of Object.entries(layout.usb)) {
    mkdirSync(path.join(hub, dir), { recursive: true });
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(path.join(hub, dir, name), `${value}\n`);
    }
  }
  const link = (classDir: string, iface: string) => {
    mkdirSync(path.join(hub, iface), { recursive: true });
    mkdirSync(classDir, { recursive: true });
    symlinkSync(path.join(hub, iface), path.join(classDir, "device"));
  };
  for (const [tty, iface] of Object.entries(layout.tty)) {
    link(path.join(root, "class/tty", tty), iface);
  }
  for (const [card, [id, iface]] of Object.entries(layout.sound)) {
    link(path.join(root, "class/sound", card), iface);
    writeFileSync(path.join(root, "class/sound", card, "id"), `${id}\n`);
  }
  mkdirSync(path.join(root, "dev"));
  const port = path.join(root, "dev/ttyACM0");
  writeFileSync(port, "");
  return { root, port };
}

function cardsFile(t: test.TestContext, text: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "asound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "cards"), text);
  return path.join(dir, "cards");
}

const NO_PACTL = "/nonexistent/pactl";

test("without PulseAudio or PipeWire, Linux lists ALSA's cards", async (t) => {
  assert.deepEqual(parseAlsaCards(VM_ASOUND_CARDS), [
    {
      id: "plughw:CARD=Device,DEV=0",
      name: "USB Audio Device",
      platform: "linux",
    },
  ]);
  const devices = await AudioCapture.listAudioDevices({
    pactl: NO_PACTL,
    asoundCards: cardsFile(t, VM_ASOUND_CARDS),
  });
  assert.deepEqual(
    devices.map((d) => d.id),
    ["plughw:CARD=Device,DEV=0"],
  );
});

test("the MK2 on agent-vm (no sound server, devices on the root hub) gets its audio", async (t) => {
  const { root, port } = fakeSysfs(t, {
    usb: { "1-1": MK2_SERIAL, "1-2": MK2_CODEC },
    tty: { ttyACM0: "1-1/1-1:1.0" },
    sound: { card0: ["Device", "1-2/1-2:1.0"] },
  });
  // The root hub is every port on the computer, so topology must not claim it.
  assert.equal(findRadioSoundCard(port, root), null);
  const match = await resolveAudioDevice(port, "ICOM", {
    sysfsRoot: root,
    pactl: NO_PACTL,
    asoundCards: cardsFile(t, VM_ASOUND_CARDS),
  });
  assert.equal(match?.deviceId, "plughw:CARD=Device,DEV=0");
  // With no sound server, ffmpeg must open that card through ALSA: sent to
  // PulseAudio it failed "Error opening input: No such process" (2026-10-23).
  assert.deepEqual(platformInputArgs("linux", match.deviceId), [
    "-f",
    "alsa",
    "-i",
    "plughw:CARD=Device,DEV=0",
  ]);
});

test("ALSA names open through ALSA, PulseAudio source names through PulseAudio", () => {
  for (const alsa of ["hw:1,0", "plughw:1,0", "plughw:CARD=Device,DEV=0"]) {
    assert.deepEqual(platformInputArgs("linux", alsa).slice(0, 2), [
      "-f",
      "alsa",
    ]);
  }
  for (const pulse of [
    "default",
    "alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback",
  ]) {
    assert.deepEqual(platformInputArgs("linux", pulse).slice(0, 2), [
      "-f",
      "pulse",
    ]);
  }
});

test("behind the radio's hub, its codec wins over a same-named headset dongle", async (t) => {
  const { root, port } = fakeSysfs(t, {
    usb: {
      "1-3": { idVendor: "0424", idProduct: "2512" },
      "1-3/1-3.1": MK2_SERIAL,
      "1-3/1-3.2": MK2_CODEC,
      "1-4": MK2_CODEC, // a USB headset dongle on the computer's own port
    },
    tty: { ttyACM0: "1-3/1-3.1/1-3.1:1.0" },
    sound: {
      card0: ["Device", "1-4/1-4:1.0"],
      card1: ["Device_1", "1-3/1-3.2/1-3.2:1.0"],
    },
  });
  const cards =
    " 0 [Device         ]: USB-Audio - USB Audio Device\n" +
    "                      C-Media Electronics Inc. USB Audio Device at usb-0000:04:00.0-4, full speed\n" +
    " 1 [Device_1       ]: USB-Audio - USB Audio Device\n" +
    "                      C-Media Electronics Inc. USB Audio Device at usb-0000:04:00.0-3.2, full speed\n";

  assert.deepEqual(findRadioSoundCard(port, root), {
    index: 1,
    id: "Device_1",
    manufacturer: "C-Media Electronics Inc.",
    product: "USB Audio Device",
  });
  const match = await resolveAudioDevice(port, "ICOM", {
    sysfsRoot: root,
    pactl: NO_PACTL,
    asoundCards: cardsFile(t, cards),
  });
  assert.deepEqual(match, {
    deviceId: "plughw:CARD=Device_1,DEV=0",
    deviceName: "C-Media Electronics Inc. USB Audio Device",
    matchMethod: "usb-topology",
  });
});

test("with a sound server, the radio's card is used through its PulseAudio source", () => {
  const card = {
    index: 1,
    id: "CODEC",
    manufacturer: "Burr-Brown from TI",
    product: "USB Audio CODEC",
  };
  const sources = [
    "alsa_input.pci-0000_00_1f.3.analog-stereo",
    "alsa_input.usb-Burr-Brown_from_TI_USB_Audio_CODEC-00.analog-stereo-input",
  ];
  assert.equal(pulseSourceFor(card, sources), sources[1]);
  // Two sources for one codec name: not ours to guess between.
  assert.equal(pulseSourceFor(card, [sources[1], `${sources[1]}.2`]), null);
});
