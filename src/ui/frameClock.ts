// One requestAnimationFrame loop for everything that moves while music
// plays. With a timer each, the lyric and scrub updates landed on vsyncs of
// their own and the compositor presented ~90 frames/s around a 55Hz field
// (measured natively 2026-10-25).

export type FrameJob = {
  every: number;
  last: number;
  run: (now: number) => void;
};

/**
 * A frame is due 1ms early, for timestamp jitter (so 1000/60 lands on every
 * vsync at 60Hz and every third at 165Hz). A slower job runs at most half a
 * frame early, so it never needs a frame of its own.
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
