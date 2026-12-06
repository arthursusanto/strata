// The visual frame clock: ONE requestAnimationFrame loop for everything that
// moves on screen while music plays — the backdrop field (~60Hz), the lyric
// clock (word fill and active line, ~10Hz) and the scrub bar (~12Hz). Each
// job keeps its own cadence but only ever runs on the clock's frames, so the
// frame that redraws the field also carries the lyric and progress changes.
// With a timer each, the lyric and scrub updates landed on vsyncs of their own
// and the compositor presented ~90 frames/s around a 55Hz field (measured
// natively 2026-10-25, docs/PERFORMANCE_QA_2026-10-25.md). The loop runs
// only while a job is registered.

export type FrameJob = {
  /** Cadence in ms. */
  every: number;
  /** When the job last ran (a frame timestamp). */
  last: number;
  run: (now: number) => void;
};

/**
 * The jobs to run on a display frame at `now`, or null while the clock's
 * next frame isn't due. The clock frames at its fastest job's cadence: a
 * frame is due once that long has passed since the last one, less 1ms for
 * timestamp jitter (so 1000/60 lands on every vsync at 60Hz and every third
 * at 165Hz). A slower job runs on the frame nearest its own
 * due time — at most half a frame early — so it never needs a frame of its
 * own while a faster job is running.
 */
export function dueJobs(jobs: Iterable<FrameJob>, now: number, lastFrame: number): FrameJob[] | null {
  const list = [...jobs];
  if (list.length === 0) return null;
  const base = Math.min(...list.map((j) => j.every));
  if (now - lastFrame < base - 1) return null;
  return list.filter((j) => now - j.last >= j.every - base / 2);
}

const jobs = new Set<FrameJob>();
let raf = 0;
let lastFrame = -Infinity;

function frame(now: number) {
  // Re-armed first, so a job that throws can't stop the clock.
  raf = requestAnimationFrame(frame);
  const due = dueJobs(jobs, now, lastFrame);
  if (due && due.length > 0) {
    lastFrame = now;
    for (const job of due) {
      if (!jobs.has(job)) continue; // stopped by a job that ran before it
      job.last = now;
      job.run(now);
    }
  }
  if (jobs.size === 0) {
    cancelAnimationFrame(raf);
    raf = 0;
  }
}

/** Run `run(now)` on the clock's frames, about every `everyMs`, until the
 *  returned function is called. The first run comes within `everyMs`. */
export function onFrames(everyMs: number, run: (now: number) => void): () => void {
  const job: FrameJob = { every: everyMs, last: performance.now(), run };
  jobs.add(job);
  if (!raf) raf = requestAnimationFrame(frame);
  return () => {
    jobs.delete(job);
    if (jobs.size === 0 && raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
}
