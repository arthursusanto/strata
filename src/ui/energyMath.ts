// The arithmetic of the audio-reactive motion. Pure (no DOM, no clock), so
// it is unit tested (tests/energyMath.test.ts) and can replay a recorded
// meter offline (scripts/perf/energy-replay.mjs). energy.ts feeds it the
// backend's loopback meter (`audio://energy`: linear RMS of the shared mix,
// one packet per ~67 ms) and steps the drive once per frame; Backdrop.tsx
// turns the drive into motion speed, amplitude and dissolve.
//
// The meter used to be divided by a slowly decaying peak and smoothed
// symmetrically over 0.6 s. A loud master sat near its own peak, so the ink
// barely changed between a verse and a chorus. Now, per packet:
//   1. loudness in dB, integrated over a few hundred ms (like EBU R128's
//      "momentary" loudness), so single beats don't shake it;
//   2. placed within the recent window's own range (its quiet and loud
//      percentiles, at least MIN_SPAN_DB wide, centred): a song's quiet
//      parts land low and its loud parts high, whatever the mastering level;
//   3. plus an onset term: a packet well above the momentary loudness (a
//      hit, a drop) adds a short surge;
// and per frame the drive follows that target with a fast attack and a slow
// release, so swells and drops read at once while motion stays fluid.

/** Every tuning constant of the audio-reactive motion. */
export const ENERGY = {
  /** Packets at or below this linear RMS are silence (a pause blip, or
   *  exclusive-mode playback, which the loopback can't hear): ignored, so
   *  the stale meter hands over to the lyric-cadence fallback. */
  SILENCE: 0.001,
  /** The backend's packet interval (src-tauri/src/audio.rs). */
  PACKET_MS: 67,
  /** Loudness integration time constant (ms). */
  LOUDNESS_TAU_MS: 300,
  /** How much of the recent past a loudness is judged against (ms). Long
   *  enough to remember a chorus through the next verse. */
  WINDOW_MS: 40_000,
  /** The window's quiet and loud ends, as percentiles of its loudness. */
  QUIET_PCT: 0.1,
  LOUD_PCT: 0.95,
  /** The narrowest range (dB) a loudness is placed in. A brickwalled master,
   *  or the first seconds of a session, moves around the middle instead of
   *  swinging end to end on small changes. */
  MIN_SPAN_DB: 8,
  /** Onset: a packet ONSET_FROM_DB above the momentary loudness starts to
   *  count; at ONSET_FULL_DB above it the surge is ONSET_GAIN. */
  ONSET_FROM_DB: 3,
  ONSET_FULL_DB: 9,
  ONSET_GAIN: 0.3,
  /** Drive follower time constants (ms): up fast, down slowly. */
  ATTACK_MS: 180,
  RELEASE_MS: 800,
  /** Amplitude moves positions directly (not through an integrated phase),
   *  so it follows the drive through one more, slower stage: its rate of
   *  change stays continuous and a surge never makes the blobs lurch. */
  AMP_TAU_MS: 900,
  /** Motion speed (phase rate) at drive 0 and 1, for ink and the fields. */
  SPEED_MIN: 0.45,
  SPEED_MAX: 2.2,
  /** Ink's drift amplitude and dissolve rate at drive 0 and 1. */
  AMP_MIN: 0.65,
  AMP_MAX: 1.4,
  DISSOLVE_MIN: 0.7,
  DISSOLVE_MAX: 1.6,
} as const;

const DB_FLOOR = -90;
const BIN_DB = 0.5;
const BINS = -DB_FLOOR / BIN_DB;

/** A rolling window of momentary loudness (as histogram bins, so the
 *  percentiles cost one pass over BINS) plus the integrator. Allocated once;
 *  feeding it allocates nothing. */
export type Dynamics = {
  /** Momentary mean square; NaN before the first packet. */
  power: number;
  /** Bin of each packet in the window, circular. */
  ring: Uint8Array;
  hist: Uint16Array;
  head: number;
  count: number;
  /** The last packet's placed loudness (0..1) and onset (0..1). */
  level: number;
  onset: number;
};

export function createDynamics(windowPackets = Math.round(ENERGY.WINDOW_MS / ENERGY.PACKET_MS)): Dynamics {
  return {
    power: NaN,
    ring: new Uint8Array(windowPackets),
    hist: new Uint16Array(BINS),
    head: 0,
    count: 0,
    level: 0.5,
    onset: 0,
  };
}

/** Forget the window, in place: a new track is placed within its own
 *  dynamics, not the last one's. */
export function resetDynamics(d: Dynamics): void {
  d.power = NaN;
  d.hist.fill(0);
  d.head = 0;
  d.count = 0;
  d.level = 0.5;
  d.onset = 0;
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const toDb = (meanSquare: number) => 10 * Math.log10(Math.max(meanSquare, 1e-12));
const binOf = (db: number) => Math.min(BINS - 1, Math.max(0, Math.floor((db - DB_FLOOR) / BIN_DB)));

/** The loudness (dB, bin centre) below which fraction `p` of the window is. */
function percentile(d: Dynamics, p: number): number {
  const rank = p * (d.count - 1);
  let seen = 0;
  for (let b = 0; b < BINS; b++) {
    seen += d.hist[b];
    if (seen > rank) return DB_FLOOR + (b + 0.5) * BIN_DB;
  }
  return 0;
}

/**
 * Feed one meter packet (linear RMS, `dtMs` since the previous packet).
 * Returns the drive target, 0..1: the momentary loudness placed in the
 * window's range, plus the onset surge.
 */
export function feedLevel(d: Dynamics, rms: number, dtMs: number): number {
  const meanSquare = rms * rms;
  const raw = toDb(meanSquare);
  const first = Number.isNaN(d.power);
  // The onset compares the packet with the loudness heard BEFORE it.
  const before = first ? raw : toDb(d.power);
  d.onset = clamp01((raw - before - ENERGY.ONSET_FROM_DB) / (ENERGY.ONSET_FULL_DB - ENERGY.ONSET_FROM_DB));
  d.power = first ? meanSquare : d.power + (meanSquare - d.power) * (1 - Math.exp(-dtMs / ENERGY.LOUDNESS_TAU_MS));
  const loudness = toDb(d.power);

  if (d.count === d.ring.length) d.hist[d.ring[d.head]]--;
  else d.count++;
  const bin = binOf(loudness);
  d.ring[d.head] = bin;
  d.hist[bin]++;
  d.head = (d.head + 1) % d.ring.length;

  const quiet = percentile(d, ENERGY.QUIET_PCT);
  const loud = percentile(d, ENERGY.LOUD_PCT);
  const span = Math.max(loud - quiet, ENERGY.MIN_SPAN_DB);
  d.level = clamp01((loudness - (quiet + loud - span) / 2) / span);
  return Math.min(1, d.level + ENERGY.ONSET_GAIN * d.onset);
}

/**
 * One step of the drive toward `target` after `dtMs`: rising with
 * ATTACK_MS, falling with RELEASE_MS. dt-exact (an exponential approach
 * never crosses its target), so a 60Hz and a 15Hz caller trace one curve.
 */
export function followDrive(current: number, target: number, dtMs: number): number {
  const tau = target > current ? ENERGY.ATTACK_MS : ENERGY.RELEASE_MS;
  return current + (target - current) * (1 - Math.exp(-dtMs / tau));
}

/** One exponential smoothing step toward `target` after `dtMs` (dt-exact). */
export function smoothEnergy(current: number, target: number, dtMs: number, tauMs: number): number {
  return current + (target - current) * (1 - Math.exp(-dtMs / tauMs));
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Motion speed (phase rate) from the drive: ink's drift and the fields. */
export const motionSpeed = (drive: number) => lerp(ENERGY.SPEED_MIN, ENERGY.SPEED_MAX, drive);
/** Ink's dissolve rate from the drive. */
export const dissolveRate = (drive: number) => lerp(ENERGY.DISSOLVE_MIN, ENERGY.DISSOLVE_MAX, drive);
/** Ink's drift amplitude from the amplitude stage (see AMP_TAU_MS). */
export const inkAmplitude = (level: number) => lerp(ENERGY.AMP_MIN, ENERGY.AMP_MAX, level);
