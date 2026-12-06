// Key auto-repeat is ~30/s, and an API seek per repeat is a rate-limit magnet.

import { onSkip, usePlayerStore } from "../lib/player";
import { durationMsNow, trackUriNow } from "./position";

// After a local skip the shown track may not have changed yet: the flush
// would pass its identity check and land on the song just skipped to.
onSkip(() => cancelScheduledSeek());

const FLUSH_MS = 300;

let target: number | null = null;
let trackUri: string | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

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
  if (ms == null || trackUriNow() !== trackUri) return;
  usePlayerStore.getState().seek(Math.min(ms, durationMsNow()));
}

export function cancelScheduledSeek(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  target = null;
}
