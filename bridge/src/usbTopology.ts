/**
 * USB topology on Linux: which sound card is built into the same radio as a
 * serial port.
 *
 * A radio with USB audio is either one composite USB device (serial and audio
 * interfaces together) or several devices behind the radio's own USB hub
 * (IC-7300: hub + CP2102 + PCM2901; IC-7300MK2: hub + Icom serial + C-Media
 * codec). Either way its sound card shares a USB device or a hub with its
 * serial port, whatever the codec calls itself. Name matching alone picks the
 * first "USB Audio" device, which can be a webcam (#5321).
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

export interface RadioSoundCard {
  /** ALSA card index, e.g. 1 for card1 */
  index: number;
  /** ALSA card id, e.g. "CODEC" or "Device" */
  id: string;
  /** USB descriptor strings of the codec, when present */
  manufacturer: string | null;
  product: string | null;
}

const readText = (file: string): string | null => {
  try {
    return readFileSync(file, "utf-8").trim();
  } catch {
    return null;
  }
};

/** The USB device directory (the one with `idVendor`) a sysfs node sits in. */
function usbDeviceDir(node: string): string | null {
  let dir = node;
  while (dir.length > 1) {
    if (existsSync(path.join(dir, "idVendor"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** A hub inside a radio or on a desk, not the computer's root hub (`usbN`). */
const isExternalHub = (dir: string) => /^\d+-[\d.]+$/.test(path.basename(dir));

function deviceOf(sysfsRoot: string, classPath: string): string | null {
  try {
    return usbDeviceDir(realpathSync(path.join(sysfsRoot, classPath, "device")));
  } catch {
    return null;
  }
}

/**
 * The sound card built into the radio whose serial port is `portPath`, or
 * null when none shares its USB device or hub. Linux only (reads sysfs).
 */
export function findRadioSoundCard(
  portPath: string,
  sysfsRoot = "/sys",
): RadioSoundCard | null {
  let tty: string;
  try {
    tty = path.basename(realpathSync(portPath));
  } catch {
    tty = path.basename(portPath);
  }
  const radio = deviceOf(sysfsRoot, path.join("class/tty", tty));
  if (!radio) return null;
  const radioHub = path.dirname(radio);

  let cards: string[];
  try {
    cards = readdirSync(path.join(sysfsRoot, "class/sound")).filter((name) =>
      /^card\d+$/.test(name),
    );
  } catch {
    return null;
  }

  const found: RadioSoundCard[] = [];
  for (const card of cards) {
    const codec = deviceOf(sysfsRoot, path.join("class/sound", card));
    if (!codec) continue;
    const sameDevice = codec === radio;
    const sameRadioHub =
      isExternalHub(radioHub) && path.dirname(codec) === radioHub;
    if (!sameDevice && !sameRadioHub) continue;
    found.push({
      index: Number(card.slice(4)),
      id: readText(path.join(sysfsRoot, "class/sound", card, "id")) ?? card,
      manufacturer: readText(path.join(codec, "manufacturer")),
      product: readText(path.join(codec, "product")),
    });
  }
  // Two codecs on one hub is not a radio we can tell apart: refuse to guess.
  return found.length === 1 ? found[0] : null;
}

/** The ffmpeg ALSA input for a card. `plughw` converts rate and channels. */
export const alsaInputFor = (card: { id: string }) =>
  `plughw:CARD=${card.id},DEV=0`;

/**
 * The PulseAudio/PipeWire source for a card. Their names carry the codec's
 * USB strings with spaces as underscores, e.g.
 * `alsa_input.usb-C-Media_Electronics_Inc._USB_Audio_Device-00.mono-fallback`.
 */
export function pulseSourceFor(
  card: RadioSoundCard,
  sources: readonly string[],
): string | null {
  if (!card.manufacturer || !card.product) return null;
  const tag = `usb-${card.manufacturer}_${card.product}`.replace(/\s+/g, "_");
  const matches = sources.filter(
    (name) => name.startsWith("alsa_input.") && name.includes(tag),
  );
  return matches.length === 1 ? matches[0] : null;
}
