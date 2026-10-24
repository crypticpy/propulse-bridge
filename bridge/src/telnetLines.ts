/**
 * Telnet text, for every telnet line reader (#4546). The same file lives in
 * collector/src/lib/ and bridge/src/, byte for byte (the two packages build
 * separately and neither imports the other); a collector test holds them
 * identical.
 *
 * Cluster nodes put more than text on the wire:
 * - Telnet commands (RFC 854): option negotiation (IAC WILL/WONT/DO/DONT
 *   and an option), subnegotiation (IAC SB ... IAC SE), and two-byte
 *   commands such as IAC GA after a prompt and IAC EOR after a line. They
 *   are dropped before the line splitter; IAC IAC is a literal 0xFF byte.
 * - Control bytes. WA9PIE's DXSpider ends every spot line "HHMMZ" then two
 *   BEL bytes (its per-user beep) before the CRLF, and String.trim() keeps
 *   BEL, so a parser anchored on the end of the line refused every spot.
 *   Each run of control bytes becomes one space, so a CR or tab inside a
 *   line never joins the words either side of it ("W1AW\rFT8" stays two
 *   words), and the framing at either end is trimmed.
 * - Bytes in more than one encoding. A line is read as UTF-8, and as
 *   Latin-1 when it is not valid UTF-8 (older clients spot in Latin-1).
 *   Lines are split on the LF byte before decoding, so a character split
 *   across two reads is whole by then.
 */

const IAC = 0xff;
const SB = 0xfa;
const SE = 0xf0;
const WILL = 0xfb;
const DONT = 0xfe;
const LF = 0x0a;
const CR = 0x0d;

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** One line's bytes as text: UTF-8, or Latin-1 when not valid UTF-8. */
export function decodeTelnetText(bytes: Uint8Array): string {
  try {
    return UTF8.decode(bytes);
  } catch {
    return Buffer.from(bytes).toString("latin1");
  }
}

/**
 * One line as text: each run of C0 control bytes or DEL becomes one space,
 * and the ends are trimmed.
 */
export function cleanTelnetLine(raw: string): string {
  let text = "";
  let inControl = false;
  for (const char of raw) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      if (!inControl) text += " ";
      inControl = true;
    } else {
      text += char;
      inControl = false;
    }
  }
  return text.trim();
}

type CommandState = "data" | "iac" | "option" | "sb" | "sb-iac";

/**
 * One connection's line reader: telnet commands out, lines split on LF,
 * each line decoded and cleaned. A partial line longer than `maxLineBytes`
 * at the end of a read is not a line any node sends, and is not kept.
 */
export class TelnetLineReader {
  private line: number[] = [];
  private state: CommandState = "data";

  constructor(private readonly maxLineBytes = 1_024) {}

  /** The whole lines this read completes, cleaned; "" for a blank line. */
  push(chunk: Uint8Array | string): string[] {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const lines: string[] = [];
    for (const byte of bytes) {
      switch (this.state) {
        case "iac":
          if (byte === IAC) this.line.push(byte);
          this.state =
            byte >= WILL && byte <= DONT
              ? "option"
              : byte === SB
                ? "sb"
                : "data";
          continue;
        case "option":
          this.state = "data";
          continue;
        case "sb":
          if (byte === IAC) this.state = "sb-iac";
          continue;
        case "sb-iac":
          this.state = byte === SE ? "data" : "sb";
          continue;
        case "data":
          break;
      }
      if (byte === IAC) {
        this.state = "iac";
      } else if (byte === LF) {
        if (this.line.at(-1) === CR) this.line.pop();
        lines.push(
          cleanTelnetLine(decodeTelnetText(Uint8Array.from(this.line))),
        );
        this.line = [];
      } else {
        this.line.push(byte);
      }
    }
    if (this.line.length > this.maxLineBytes) this.line = [];
    return lines;
  }

  /** The text after the last line end, such as a prompt with none. */
  partial(): string {
    return decodeTelnetText(Uint8Array.from(this.line));
  }

  /** Forgets the partial line (a prompt once it has been answered). */
  discardPartial(): void {
    this.line = [];
  }
}
