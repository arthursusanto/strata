import { usePlayerStore } from "../lib/player";
import { liveOverrides, positionAt } from "../lib/playerMath";

export function positionMsNow(): number {
  return positionAt(usePlayerStore.getState(), performance.now());
}

export function durationMsNow(): number {
  return trackNow()?.duration_ms ?? 0;
}

export function trackUriNow(): string | null {
  return trackNow()?.uri ?? null;
}

function trackNow() {
  const s = usePlayerStore.getState();
  return liveOverrides(s, performance.now())?.item ?? s.server?.item ?? null;
}
