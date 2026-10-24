import assert from "node:assert/strict";
import test from "node:test";
import {
  bandFromFreq,
  bandFromHz,
  BandTracker,
  type BandChange,
} from "./bands.js";

/**
 * Band edges from the published allocations the table follows (ITU Radio
 * Regulations Article 5, all three regions combined; FCC Part 97.301).
 */
test("band edges are inside the band, one step past them is not", () => {
  const edges: Array<[string, number, number]> = [
    ["2200m", 135.7, 137.8],
    ["630m", 472, 479],
    ["160m", 1800, 2000],
    ["80m", 3500, 4000],
    ["40m", 7000, 7300],
    ["30m", 10100, 10150],
    ["20m", 14000, 14350],
    ["17m", 18068, 18168],
    ["15m", 21000, 21450],
    ["12m", 24890, 24990],
    ["10m", 28000, 29700],
    ["6m", 50000, 54000],
    ["2m", 144000, 148000],
    ["70cm", 420000, 450000],
    ["23cm", 1240000, 1300000],
  ];
  for (const [band, lo, hi] of edges) {
    assert.equal(bandFromFreq(lo), band, `${band} low edge`);
    assert.equal(bandFromFreq(hi), band, `${band} high edge`);
    assert.equal(bandFromFreq(lo - 0.1), null, `below ${band}`);
    assert.equal(bandFromFreq(hi + 0.1), null, `above ${band}`);
  }
});

test("a rig frequency in Hz maps to its band, anything else to out of band", () => {
  assert.equal(bandFromHz(14_074_000), "20m");
  assert.equal(bandFromHz(15_000_000), null);
  assert.equal(bandFromHz(undefined), null);
  assert.equal(bandFromHz(Number.NaN), null);
});

/** Timers the test advances by hand. */
function manualTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    timers: {
      setTimeout: (fn: () => void, ms: number) => {
        const id = next++;
        pending.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: (id: unknown) => {
        pending.delete(id as number);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(id);
          t.fn();
        }
      }
    },
  };
}

function tracker() {
  const changes: BandChange[] = [];
  const clock = manualTimers();
  const t = new BandTracker((c) => changes.push(c), 750, clock.timers);
  return { t, changes, clock };
}

test("the first band after connecting is where the radio is, not a change", () => {
  const { t, changes, clock } = tracker();
  t.update(14_074_000);
  clock.advance(2_000);
  assert.deepEqual(changes, []);
});

test("a new band is reported once it has held for the settle time", () => {
  const { t, changes, clock } = tracker();
  t.update(14_074_000);
  t.update(7_074_000);
  clock.advance(749);
  assert.deepEqual(changes, []);
  t.update(7_076_000);
  clock.advance(1);
  assert.deepEqual(changes, [{ from: "20m", to: "40m", frequency: 7_076_000 }]);
});

test("sweeping the VFO back and forth across a band edge reports nothing", () => {
  const { t, changes, clock } = tracker();
  t.update(14_349_000);
  for (let i = 0; i < 10; i++) {
    t.update(14_351_000);
    clock.advance(300);
    t.update(14_349_000);
    clock.advance(300);
  }
  clock.advance(2_000);
  assert.deepEqual(changes, []);
});

test("leaving every band is reported as out of band, and coming back as a change", () => {
  const { t, changes, clock } = tracker();
  t.update(14_074_000);
  t.update(15_000_000);
  clock.advance(750);
  t.update(14_074_000);
  clock.advance(750);
  assert.deepEqual(changes, [
    { from: "20m", to: null, frequency: 15_000_000 },
    { from: null, to: "20m", frequency: 14_074_000 },
  ]);
});

test("a disconnect forgets the band without reporting a change", () => {
  const { t, changes, clock } = tracker();
  t.update(14_074_000);
  t.update(7_074_000);
  t.reset();
  clock.advance(2_000);
  t.update(7_074_000);
  clock.advance(2_000);
  assert.deepEqual(changes, []);
});
