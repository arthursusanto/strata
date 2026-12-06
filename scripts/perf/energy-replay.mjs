// Replay a meter log (scripts/perf/energy-log.mjs) through the motion
// mapping (src/ui/energyMath.ts) exactly as the app steps it: every packet
// fed at its own time, the drive followed on 60Hz frames between packets.
//
//   node --experimental-strip-types scripts/perf/energy-replay.mjs energy.jsonl [--every 500]
//
// Prints one row per `--every` ms: the meter (dBFS), the placed loudness,
// the strongest onset, the drive and the ink's speed, and the measured
// on-screen motion when the log has it. Tune ENERGY against a real song
// with this, not by ear alone.
import { readFile } from "node:fs/promises";
import { ENERGY, createDynamics, feedLevel, followDrive, motionSpeed } from "../../src/ui/energyMath.ts";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const every = Number(args[args.indexOf("--every") + 1] || 500) || 500;
const rows = (await readFile(file, "utf8"))
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const packets = rows.filter((r) => r.k === "e" && r.level > ENERGY.SILENCE);
const motion = rows.filter((r) => r.k === "m");
if (packets.length === 0) throw new Error("no packets above silence in the log");

const d = createDynamics();
const t0 = packets[0].t;
const end = packets[packets.length - 1].t;
const FRAME = 1000 / 60;
let drive = 0.35;
let target = 0.5;
let next = 0;
let lastAt = -Infinity;
const buckets = [];
for (let t = t0; t <= end; t += FRAME) {
  let onset = 0;
  let db = null;
  while (next < packets.length && packets[next].t <= t) {
    const p = packets[next++];
    const dt = Number.isFinite(lastAt) ? Math.min(p.t - lastAt, 2000) : ENERGY.PACKET_MS;
    lastAt = p.t;
    target = feedLevel(d, p.level, dt);
    onset = Math.max(onset, d.onset);
    db = 20 * Math.log10(p.level);
  }
  drive = followDrive(drive, target, FRAME);
  const i = Math.floor((t - t0) / every);
  const b = (buckets[i] ??= { db: [], level: [], onset: 0, drive: [], speed: [] });
  if (db != null) b.db.push(db);
  b.level.push(d.level);
  b.onset = Math.max(b.onset, onset);
  b.drive.push(drive);
  b.speed.push(motionSpeed(drive));
}
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
console.log("    t s   meter dB   level  onset   drive   speed   motion");
buckets.forEach((b, i) => {
  if (!b) return;
  const from = t0 + i * every;
  const m = motion.filter((r) => r.t >= from && r.t < from + every).map((r) => r.diff);
  console.log(
    [
      ((i * every) / 1000).toFixed(1).padStart(7),
      mean(b.db).toFixed(1).padStart(10),
      mean(b.level).toFixed(2).padStart(7),
      b.onset.toFixed(2).padStart(6),
      mean(b.drive).toFixed(2).padStart(7),
      mean(b.speed).toFixed(2).padStart(7),
      (m.length ? mean(m).toFixed(2) : "").padStart(8),
    ].join(""),
  );
});
const speeds = buckets.filter(Boolean).flatMap((b) => b.speed).sort((a, b) => a - b);
const q = (p) => speeds[Math.min(speeds.length - 1, Math.floor(p * speeds.length))];
console.log(`speed p5 ${q(0.05).toFixed(2)}  p50 ${q(0.5).toFixed(2)}  p95 ${q(0.95).toFixed(2)}`);
