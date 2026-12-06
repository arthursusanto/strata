import assert from "node:assert/strict";
import test from "node:test";
import {
  ENERGY,
  createDynamics,
  feedLevel,
  followDrive,
  motionSpeed,
  resetDynamics,
  smoothEnergy,
  type Dynamics,
} from "../src/ui/energyMath.ts";

const rmsOf = (db: number) => Math.pow(10, db / 20);

/** Feed `ms` of packets at `db` (with a small deterministic wobble);
 *  returns the targets. */
function feed(d: Dynamics, db: number, ms: number, wobbleDb = 0.5): number[] {
  const out: number[] = [];
  for (let t = 0; t < ms; t += ENERGY.PACKET_MS) {
    const w = wobbleDb * Math.sin(out.length * 1.7);
    out.push(feedLevel(d, rmsOf(db + w), ENERGY.PACKET_MS));
  }
  return out;
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const tail = (xs: number[], n: number) => xs.slice(-n);

test("smoothing follows the same curve at 60Hz and 15Hz", () => {
  const settle = (step: (e: number, dt: number) => number, dtMs: number, totalMs: number) => {
    let e = 0;
    for (let t = 0; t < totalMs; t += dtMs) e = step(e, dtMs);
    return e;
  };
  const amp = (e: number, dt: number) => smoothEnergy(e, 1, dt, ENERGY.AMP_TAU_MS);
  const up = (e: number, dt: number) => followDrive(e, 1, dt);
  for (const step of [amp, up]) {
    const at60 = settle(step, 1000 / 60, 1200);
    const at15 = settle(step, 67, 1206);
    assert.ok(Math.abs(at60 - at15) < 0.01, `${at60} vs ${at15}`);
  }
  const expected = 1 - Math.exp(-1);
  assert.ok(Math.abs(settle(amp, ENERGY.AMP_TAU_MS / 36, ENERGY.AMP_TAU_MS) - expected) < 1e-9);
});

test("the drive rises fast and falls slowly", () => {
  // Frames (60Hz) until 90% of a full swing.
  const frames = (from: number, to: number) => {
    let e = from;
    let n = 0;
    while (Math.abs(to - e) > 0.1 * Math.abs(to - from)) {
      e = followDrive(e, to, 1000 / 60);
      n++;
    }
    return (n * 1000) / 60;
  };
  const rise = frames(0, 1);
  const fall = frames(1, 0);
  assert.ok(rise < 500, `a swell should read within half a second, took ${rise} ms`);
  assert.ok(fall > 3 * rise, `a drop should ease off, not cut: rise ${rise} ms, fall ${fall} ms`);
  assert.ok(fall < 2500, `the release should still land in a couple of seconds, took ${fall} ms`);
});

test("a steady level sits mid-range, however loud the master", () => {
  for (const db of [-40, -25, -10]) {
    const d = createDynamics();
    const level = mean(tail(feed(d, db, 10_000), 30));
    assert.ok(Math.abs(level - 0.5) < 0.08, `${db} dB → ${level}`);
  }
});

test("a song's quiet and loud parts span the range, independent of its gain", () => {
  const song = (gainDb: number) => {
    const d = createDynamics();
    const verse = feed(d, -30 + gainDb, 20_000);
    const chorus = feed(d, -20 + gainDb, 20_000);
    const verse2 = feed(d, -30 + gainDb, 10_000);
    return { verse, chorus, verse2 };
  };
  const quiet = song(0);
  const loud = song(14); // a hot master: the old peak gain pinned it near 1
  for (const s of [quiet, loud]) {
    assert.ok(mean(tail(s.chorus, 30)) > 0.9, `chorus ${mean(tail(s.chorus, 30))}`);
    assert.ok(mean(tail(s.verse2, 30)) < 0.1, `second verse ${mean(tail(s.verse2, 30))}`);
  }
  // Gain-invariant: the same dynamics map the same way, packet for packet.
  const a = [...quiet.verse, ...quiet.chorus, ...quiet.verse2];
  const b = [...loud.verse, ...loud.chorus, ...loud.verse2];
  const worst = Math.max(...a.map((v, i) => Math.abs(v - b[i])));
  assert.ok(worst < 0.07, `gain changed the mapping by ${worst}`);
});

test("a narrow-range master stays around the middle", () => {
  const d = createDynamics();
  feed(d, -9, 20_000, 0); // warm the window
  const out: number[] = [];
  for (let i = 0; i < 300; i++) {
    const db = -9 + 1.5 * Math.sin(i / 8); // ±1.5 dB swells
    out.push(feedLevel(d, rmsOf(db), ENERGY.PACKET_MS));
  }
  assert.ok(Math.min(...out) > 0.2 && Math.max(...out) < 0.8, `${Math.min(...out)}..${Math.max(...out)}`);
  assert.ok(Math.max(...out) - Math.min(...out) > 0.15, "small swells should still show");
});

test("the window rolls: a long quiet passage becomes the new normal", () => {
  const d = createDynamics();
  feed(d, -15, 20_000);
  const justAfter = mean(feed(d, -30, 3000).slice(10));
  feed(d, -30, ENERGY.WINDOW_MS);
  const later = mean(tail(feed(d, -30, 3000), 30));
  assert.ok(justAfter < 0.1, `quiet right after loud ${justAfter}`);
  assert.ok(Math.abs(later - 0.5) < 0.1, `quiet once the loud part left the window ${later}`);
});

test("a new track is placed within its own dynamics, not the last one's", () => {
  const d = createDynamics();
  feed(d, -14, 60_000); // a loud master
  feed(d, -8, 20_000);
  resetDynamics(d);
  // A quiet master next: its verse and chorus span the range at once.
  const verse = feed(d, -34, 10_000);
  const chorus = feed(d, -28, 10_000);
  assert.ok(mean(tail(chorus, 30)) > 0.8, `chorus ${mean(tail(chorus, 30))}`);
  assert.ok(mean(tail(verse, 30)) > 0.3, `verse sits mid-range alone, ${mean(tail(verse, 30))}`);
  assert.ok([...verse, ...chorus].every(Number.isFinite));
  // Without the reset the same quiet track crawls at the bottom.
  const stale = createDynamics();
  feed(stale, -14, 60_000);
  feed(stale, -8, 20_000);
  assert.ok(mean(tail(feed(stale, -34, 10_000), 30)) < 0.05);
});

test("an onset adds a surge on top of the level; steady packets add none", () => {
  const d = createDynamics();
  feed(d, -30, 10_000, 0);
  assert.equal(d.onset, 0);
  const steady = d.level;
  const target = feedLevel(d, rmsOf(-30 + 12), ENERGY.PACKET_MS); // a hit, +12 dB
  assert.equal(d.onset, 1);
  assert.ok(Math.abs(target - Math.min(1, d.level + ENERGY.ONSET_GAIN)) < 1e-12);
  assert.ok(target > steady + ENERGY.ONSET_GAIN * 0.9, `${target} vs ${steady}`);
  // A small rise is level, not onset.
  const e = createDynamics();
  feed(e, -30, 10_000, 0);
  feedLevel(e, rmsOf(-30 + ENERGY.ONSET_FROM_DB - 0.5), ENERGY.PACKET_MS);
  assert.equal(e.onset, 0);
});

test("motion speed spans SPEED_MIN..SPEED_MAX", () => {
  assert.equal(motionSpeed(0), ENERGY.SPEED_MIN);
  assert.equal(motionSpeed(1), ENERGY.SPEED_MAX);
  assert.ok(motionSpeed(0.5) > motionSpeed(0.4));
});
