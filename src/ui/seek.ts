// Keyboard seek accumulator. Key auto-repeat is ~30/s, and firing an API
// seek (plus a sync-loop nudge) per repeat is a rate-limit magnet. Each step
// moves the optimistic position instantly; the real command goes out at most
// every 300ms with the latest target — and only if the track it was aimed at
// is still the one loaded, clamped to that track's duration.

import { onSkip, usePlayerStore } from "../lib/player";
import { durationMsNow, trackUriNow } from "./position";

// A local Next/Previous retires the pending seek even when the shown track
// has not changed yet (no fresh queue hint → no optimistic swap): the flush
// would otherwise pass the identity check and land on the song just skipped to.
onSkip(() => cancelScheduledSeek());

const FLUSH_MS = 300;

let target: number | null = null;
let trackUri: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Move the shown position to `ms` now; the seek command follows shortly. */
export function scheduleSeek(ms: number): void {
  target = ms;
  trackUri = trackUriNow();
  usePlayerStore.getState().preview({ progress_ms: ms, progressAt: performance.now() });
  if (!timer) timer = setTimeout(flush, FLUSH_MS);
}

function flush(): void {
  timer = null;
  const ms = target;
  target = null;
  // The song changed under the pending seek (Spotify advanced, or Next was
  // pressed): a seek meant for the old track must not land on the new one.
  if (ms == null || trackUriNow() !== trackUri) return;
  usePlayerStore.getState().seek(Math.min(ms, durationMsNow()));
}

export function cancelScheduledSeek(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  target = null;
}
