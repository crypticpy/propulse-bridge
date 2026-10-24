/**
 * ProPulse Bridge — the one amateur band table, and band-change events (#5013).
 *
 * The frontend reads this same table (`src/lib/utils/bandFromFreq.ts`
 * re-exports it), so the bridge and the app never disagree about which band
 * a frequency is on. Keep this file free of imports: the browser bundle
 * includes it.
 */

/** Band definition with frequency range in kHz */
export interface BandRange {
  name: string;
  min: number;
  max: number;
}

/**
 * Amateur radio HF/VHF/UHF band ranges in kHz.
 * Covers all major allocations (ITU Regions 1, 2, 3 combined).
 */
export const BAND_RANGES: readonly BandRange[] = [
  { name: "2200m", min: 135.7, max: 137.8 },
  { name: "630m", min: 472, max: 479 },
  { name: "160m", min: 1800, max: 2000 },
  { name: "80m", min: 3500, max: 4000 },
  { name: "60m", min: 5330, max: 5410 },
  { name: "40m", min: 7000, max: 7300 },
  { name: "30m", min: 10100, max: 10150 },
  { name: "20m", min: 14000, max: 14350 },
  { name: "17m", min: 18068, max: 18168 },
  { name: "15m", min: 21000, max: 21450 },
  { name: "12m", min: 24890, max: 24990 },
  { name: "10m", min: 28000, max: 29700 },
  { name: "6m", min: 50000, max: 54000 },
  { name: "2m", min: 144000, max: 148000 },
  { name: "70cm", min: 420000, max: 450000 },
  { name: "23cm", min: 1240000, max: 1300000 },
];

/**
 * Get amateur band name from a frequency in kHz.
 *
 * @param freqKHz - Frequency in kHz
 * @returns Band name (e.g., "20m") or null if outside any band
 */
export function bandFromFreq(freqKHz: number): string | null {
  for (const band of BAND_RANGES) {
    if (freqKHz >= band.min && freqKHz <= band.max) {
      return band.name;
    }
  }
  return null;
}

/** Band name for a frequency in Hz (the rig's unit), or null if out of band. */
export function bandFromHz(frequencyHz: number | undefined): string | null {
  if (typeof frequencyHz !== "number" || !Number.isFinite(frequencyHz)) {
    return null;
  }
  return bandFromFreq(frequencyHz / 1000);
}

// ----------------------------------------------------------------------------
// Band-change events
// ----------------------------------------------------------------------------

export interface BandChange {
  /** The band before; null when the radio was out of band */
  from: string | null;
  /** The band now; null when the radio is out of band */
  to: string | null;
  /** The frequency (Hz) that settled on the new band */
  frequency: number;
}

interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

/** How long a new band must hold before it counts as a change. */
export const BAND_SETTLE_MS = 750;

/**
 * Reports a band change once the radio has stayed on the new band for
 * `settleMs`, so sweeping the VFO across a band edge (14.349 → 14.351 →
 * 14.349) reports nothing. The first band seen after `reset()` is where the
 * radio already is, not a change.
 */
export class BandTracker {
  private settled: string | null | undefined = undefined;
  private pending: { band: string | null; frequency: number } | null = null;
  private timer: unknown = null;

  constructor(
    private readonly onChange: (change: BandChange) => void,
    private readonly settleMs = BAND_SETTLE_MS,
    private readonly timers: Timers = {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) =>
        clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
  ) {}

  update(frequencyHz: number | undefined): void {
    if (typeof frequencyHz !== "number" || !Number.isFinite(frequencyHz)) {
      return;
    }
    const band = bandFromHz(frequencyHz);
    if (this.settled === undefined) {
      this.settled = band;
      return;
    }
    if (band === this.settled) {
      this.cancel();
      return;
    }
    if (this.pending?.band === band) {
      // Still heading for the same band: keep the clock, track the frequency.
      this.pending.frequency = frequencyHz;
      return;
    }
    this.cancel();
    this.pending = { band, frequency: frequencyHz };
    this.timer = this.timers.setTimeout(() => this.settle(), this.settleMs);
  }

  /** The radio disconnected: forget its band without reporting a change. */
  reset(): void {
    this.cancel();
    this.settled = undefined;
  }

  private settle(): void {
    this.timer = null;
    const pending = this.pending;
    this.pending = null;
    if (!pending || this.settled === undefined) return;
    const from = this.settled;
    this.settled = pending.band;
    this.onChange({ from, to: pending.band, frequency: pending.frequency });
  }

  private cancel(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
    this.pending = null;
  }
}
