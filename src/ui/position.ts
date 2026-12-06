// Imperative reads of the interpolated play position (same math as
// useProgress, without subscribing) — for keyboard seeks and the 3D scene's
// per-frame loop, where a React re-render per frame is unwanted.

import { usePlayerStore } from "../lib/player";
import { liveOverrides, positionAt } from "../lib/playerMath";

export function positionMsNow(): number {
  return positionAt(usePlayerStore.getState(), performance.now());
}

/** The effective (optimistic-swap-aware) track's duration; 0 when none. */
export function durationMsNow(): number {
  return trackNow()?.duration_ms ?? 0;
}

/** The effective track's uri; null when nothing is loaded. */
export function trackUriNow(): string | null {
  return trackNow()?.uri ?? null;
}

function trackNow() {
  const s = usePlayerStore.getState();
  return liveOverrides(s, performance.now())?.item ?? s.server?.item ?? null;
}
