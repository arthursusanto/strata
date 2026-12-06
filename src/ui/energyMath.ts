export const ENERGY = {
  SILENCE: 0.001,
  /** The backend's packet interval. */
  PACKET_MS: 67,
  LOUDNESS_TAU_MS: 300,
  WINDOW_MS: 40_000,
  QUIET_PCT: 0.1,
  LOUD_PCT: 0.95,
  MIN_SPAN_DB: 8,
  ONSET_FROM_DB: 3,
  ONSET_FULL_DB: 9,
  ONSET_GAIN: 0.3,
  ATTACK_MS: 180,
  RELEASE_MS: 800,
  /** Amplitude moves positions directly, not through an integrated phase:
   *  without this slower stage a surge makes the blobs lurch. */
  AMP_TAU_MS: 900,
  SPEED_MIN: 0.45,
  SPEED_MAX: 2.2,
  AMP_MIN: 0.65,
  AMP_MAX: 1.4,
  DISSOLVE_MIN: 0.7,
  DISSOLVE_MAX: 1.6,
} as const;

const DB_FLOOR = -90;
const BIN_DB = 0.5;
const BINS = -DB_FLOOR / BIN_DB;

export type Dynamics = {
  power: number;
  ring: Uint8Array;
  hist: Uint16Array;
  head: number;
  count: number;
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

function percentile(d: Dynamics, p: number): number {
  const rank = p * (d.count - 1);
  let seen = 0;
  for (let b = 0; b < BINS; b++) {
    seen += d.hist[b];
    if (seen > rank) return DB_FLOOR + (b + 0.5) * BIN_DB;
  }
  return 0;
}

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

export function followDrive(current: number, target: number, dtMs: number): number {
  const tau = target > current ? ENERGY.ATTACK_MS : ENERGY.RELEASE_MS;
  return current + (target - current) * (1 - Math.exp(-dtMs / tau));
}

export function smoothEnergy(current: number, target: number, dtMs: number, tauMs: number): number {
  return current + (target - current) * (1 - Math.exp(-dtMs / tauMs));
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

export const motionSpeed = (drive: number) => lerp(ENERGY.SPEED_MIN, ENERGY.SPEED_MAX, drive);
export const dissolveRate = (drive: number) => lerp(ENERGY.DISSOLVE_MIN, ENERGY.DISSOLVE_MAX, drive);
export const inkAmplitude = (level: number) => lerp(ENERGY.AMP_MIN, ENERGY.AMP_MAX, level);
