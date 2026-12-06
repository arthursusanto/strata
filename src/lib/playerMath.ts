import type { Device, PlaybackDisallows, PlaybackState, RepeatMode, Track } from "./types";

export type Overrides = {
  is_playing?: boolean;
  shuffle_state?: boolean;
  repeat_state?: RepeatMode;
  volume?: number;
  progress_ms?: number;
  progressAt?: number;
  item?: Track;
  expiresAt: number;
};

export type PositionSource = {
  server: PlaybackState | null;
  serverAt: number;
  overrides: Overrides | null;
};

export function liveOverrides(s: PositionSource, now: number): Overrides | null {
  return s.overrides && s.overrides.expiresAt > now ? s.overrides : null;
}

export function positionAt(s: PositionSource, now: number): number {
  const o = liveOverrides(s, now);
  const playing = o?.is_playing ?? s.server?.is_playing ?? false;
  let base: number;
  let baseAt: number;
  if (o?.progress_ms != null) {
    base = o.progress_ms;
    baseAt = o.progressAt ?? s.serverAt;
  } else {
    base = s.server?.progress_ms ?? 0;
    baseAt = s.serverAt;
  }
  const duration = (o?.item ?? s.server?.item)?.duration_ms ?? 0;
  const elapsed = playing ? now - baseAt : 0;
  return Math.min(base + elapsed, duration || base + elapsed);
}

/** Anchors the position at `now`, so a pause holds the position the user saw
 *  instead of snapping back to the last server base. */
export function playStateOverride(
  s: PositionSource,
  playing: boolean,
  now: number,
): Pick<Overrides, "is_playing" | "progress_ms" | "progressAt"> {
  return { is_playing: playing, progress_ms: positionAt(s, now), progressAt: now };
}

/** Spotify's own rule: Previous restarts the song once this far in. */
export const RESTART_AFTER_MS = 3000;

export function previousIntent(positionMs: number): "restart" | "previous" {
  return positionMs >= RESTART_AFTER_MS ? "restart" : "previous";
}

/** The queue can be reordered in Spotify without any event reaching us. */
export const NEXT_HINT_FRESH_MS = 10_000;

export function nextHintFresh(ageMs: number): boolean {
  return ageMs <= NEXT_HINT_FRESH_MS;
}

export type Control =
  | "play"
  | "pause"
  | "seek"
  | "next"
  | "previous"
  | "shuffle"
  | "repeat"
  | "volume";

/** The lyric clock once settled exactly one 67 ms tick ahead, and every
 *  per-track timing fix was made against that. */
export const LYRIC_LEAD_MS = 67;

/** Two ticks of the ~10Hz clock it was tuned on. */
const LYRIC_MAX_STEP_MS = 200;

export function stepLyricClock(
  shown: number | null,
  target: number,
  elapsedMs: number,
  playing: boolean,
): number {
  const goal = playing ? target + LYRIC_LEAD_MS : target;
  if (shown == null || Math.abs(goal - shown) > 1500) return goal;
  const dt = Math.min(elapsedMs, LYRIC_MAX_STEP_MS);
  if (!playing) return shown + (goal - shown) * Math.min(dt / 300, 1);
  // Warped by where it would land unwarped, so a steady clock settles on
  // the goal itself, whatever the tick.
  return shown + dt * (1 + Math.max(-0.45, Math.min(0.45, (goal - shown - dt) / 800)));
}

/** Spotify's `pausing` and `resuming` echo the state they were reported in,
 *  so right after a play/pause, until the snapshot catches up, they would
 *  refuse the very control the user now sees (seen natively 2026-10-25).
 *  Memoized per reported object, so the view stays referentially stable for
 *  `useShallow`. */
const flippedDisallows = new WeakMap<PlaybackDisallows, PlaybackDisallows>();
export function liveDisallows(
  reported: PlaybackDisallows | null,
  reportedPlaying: boolean | undefined,
  playing: boolean,
): PlaybackDisallows | null {
  if (!reported || reportedPlaying === undefined || reportedPlaying === playing) return reported;
  let live = flippedDisallows.get(reported);
  if (!live) {
    const { pausing: _pausing, resuming: _resuming, ...rest } = reported;
    live = rest;
    flippedDisallows.set(reported, live);
  }
  return live;
}

export function controlBlocked(
  view: {
    device: Device | null;
    disallows: PlaybackDisallows | null;
    repeat: RepeatMode;
  },
  control: Control,
): string | null {
  if (view.device?.is_restricted) return "Spotify can't control this device";
  if (control === "volume") {
    return view.device && !view.device.supports_volume
      ? "This device doesn't support volume control"
      : null;
  }
  const d = view.disallows ?? {};
  const disallowed =
    control === "play"
      ? d.resuming
      : control === "pause"
        ? d.pausing
        : control === "seek"
          ? d.seeking
          : control === "next"
            ? d.skipping_next
            : control === "previous"
              ? d.skipping_prev
              : control === "shuffle"
                ? d.toggling_shuffle
                : // Repeat cycles off → context → track → off; the step out of
                  // "context" is the track toggle, every other step is context.
                  view.repeat === "context"
                  ? d.toggling_repeat_track
                  : d.toggling_repeat_context;
  return disallowed ? "Not available for what's playing" : null;
}

/** Spotify's DJ plays as this playlist context. */
export const DJ_CONTEXT = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";

/** A client that stopped with nothing loaded still reports its device,
 *  paused, with no item. The DJ between songs has no item either, but keeps
 *  its context. */
export function liveState(s: PlaybackState | null): PlaybackState | null {
  return s && (s.item || s.is_playing || s.context?.uri === DJ_CONTEXT) ? s : null;
}
