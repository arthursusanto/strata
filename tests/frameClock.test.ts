import assert from "node:assert/strict";
import test from "node:test";
import { dueJobs, type FrameJob } from "../src/ui/frameClock.ts";
import { INK_FRAME_MS } from "../src/ui/inkPool.ts";
import { VISUAL_TICK_MS } from "../src/ui/visualCadence.ts";

/** Drive the clock over `seconds` of a display's vsyncs; the run times of
 *  each job (cadences `everys`), in ms. */
function simulate(displayHz: number, everys: number[], seconds = 10): number[][] {
  const period = 1000 / displayHz;
  const runs = everys.map(() => [] as number[]);
  const jobs: FrameJob[] = everys.map((every, i) => ({
    every,
    last: 0,
    run: (now) => runs[i].push(now),
  }));
  let lastFrame = -Infinity;
  for (let k = 1; k <= displayHz * seconds; k++) {
    const now = k * period;
    const due = dueJobs(jobs, now, lastFrame);
    if (!due || due.length === 0) continue;
    lastFrame = now;
    for (const job of due) {
      job.last = now;
      job.run(now);
    }
  }
  return runs;
}

const rate = (times: number[], seconds = 10) => Math.round(times.length / seconds);
const gaps = (times: number[]) => times.slice(1).map((t, i) => +(t - times[i]).toFixed(3));

test("the field frames on every vsync at 60Hz and every third at 165Hz", () => {
  assert.equal(rate(simulate(60, [INK_FRAME_MS])[0]), 60);
  assert.equal(rate(simulate(120, [INK_FRAME_MS])[0]), 60);
  assert.equal(rate(simulate(144, [INK_FRAME_MS])[0]), 48);
  assert.equal(rate(simulate(165, [INK_FRAME_MS])[0]), 55);
  assert.equal(rate(simulate(330, [INK_FRAME_MS])[0]), 55);
  // Exactly regular: always three 165Hz vsyncs apart.
  assert.deepEqual([...new Set(gaps(simulate(165, [INK_FRAME_MS])[0]))], [+(3000 / 165).toFixed(3)]);
});

test("the field's frame gate tolerates 60Hz timestamp jitter", () => {
  const ink = { every: INK_FRAME_MS, last: 0, run: () => {} };
  assert.deepEqual(dueJobs([ink], 16.2, 0), [ink]);
  assert.equal(dueJobs([ink], 12.5, 0), null);
});

test("lyric and progress updates ride the field's frames without changing them", () => {
  for (const hz of [60, 144, 165]) {
    const alone = simulate(hz, [INK_FRAME_MS])[0];
    const [ink, lyric, progress] = simulate(hz, [INK_FRAME_MS, VISUAL_TICK_MS, 80]);
    assert.deepEqual(ink, alone, `${hz}Hz: the field's cadence is untouched`);
    const frames = new Set(ink);
    assert.ok(lyric.every((t) => frames.has(t)), `${hz}Hz: lyric updates only on field frames`);
    assert.ok(progress.every((t) => frames.has(t)), `${hz}Hz: progress updates only on field frames`);
    assert.ok(rate(lyric) >= 9 && rate(lyric) <= 10, `${hz}Hz: lyric clock ~10Hz, got ${rate(lyric)}`);
    assert.ok(rate(progress) >= 11 && rate(progress) <= 14, `${hz}Hz: progress ~12Hz, got ${rate(progress)}`);
  }
  // 60Hz: the lyric clock is exactly every sixth frame.
  assert.deepEqual([...new Set(gaps(simulate(60, [INK_FRAME_MS, VISUAL_TICK_MS])[1]))], [+(6000 / 60).toFixed(3)]);
});

test("a lone slow job frames at its own cadence", () => {
  const [lyric] = simulate(165, [VISUAL_TICK_MS]);
  assert.equal(rate(lyric), 10);
});

test("no jobs, no frames", () => {
  assert.equal(dueJobs([], 100, 0), null);
});
