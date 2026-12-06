// Pure playback math shared by the player store and its imperative readers
// (no React, no IPC — unit-testable under plain Node).

import type { Device, PlaybackDisallows, PlaybackState, RepeatMode, Track } from "./types";

export type Overrides = {
  is_playing?: boolean;
  shuffle_state?: boolean;
  repeat_state?: RepeatMode;
  volume?: number;
  progress_ms?: number;
  progressAt?: number;
  /** Optimistic track swap (next-from-queue). Cleared when the server's track changes. */
  item?: Track;
  expiresAt: number;
};

/** The slice of player state the position math reads. */
export type PositionSource = {
  server: PlaybackState | null;
  serverAt: number;
  overrides: Overrides | null;
};

export function liveOverrides(s: PositionSource, now: number): Overrides | null {
  return s.overrides && s.overrides.expiresAt > now ? s.overrides : null;
}

/** Interpolated play position at `now` (same clock as `serverAt`/`progressAt`). */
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
  // Duration follows the EFFECTIVE track: an optimistic next() must clamp
  // against the new track's length, not the outgoing one's.
  const duration = (o?.item ?? s.server?.item)?.duration_ms ?? 0;
  const elapsed = playing ? now - baseAt : 0;
  return Math.min(base + elapsed, duration || base + elapsed);
}

/** Optimistic play/pause: flip `is_playing` AND anchor the interpolated
 *  position at `now`, so a pause holds the position the user saw instead of
 *  snapping back to the last server base. */
export function playStateOverride(
  s: PositionSource,
  playing: boolean,
  now: number,
): Pick<Overrides, "is_playing" | "progress_ms" | "progressAt"> {
  return { is_playing: playing, progress_ms: positionAt(s, now), progressAt: now };
}

/** Restart threshold: Previous restarts the current song once this far in;
 *  earlier than that it goes to the previous track (Spotify's own rule). */
export const RESTART_AFTER_MS = 3000;

export function previousIntent(positionMs: number): "restart" | "previous" {
  return positionMs >= RESTART_AFTER_MS ? "restart" : "previous";
}

/** The next-track hint is only trusted for an optimistic swap while fresh:
 *  the queue can be reordered in Spotify without any event reaching us. */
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

/** How far the lyric clock runs ahead of the play position while playing.
 *  The old 67 ms clock warped its rate against the previous tick's value,
 *  so it settled exactly one tick ahead, and every per-track timing fix was
 *  made against that; the lead is kept as a constant, not as a tick. */
export const LYRIC_LEAD_MS = 67;

/** The most one step of the lyric clock covers: two ticks of the ~10Hz
 *  clock it was tuned on, kept at any step rate. */
const LYRIC_MAX_STEP_MS = 200;

/**
 * One step of the lyric clock (player.ts) towards the calibrated play
 * position `target`, `elapsedMs` after its last step. Playing, it aims
 * LYRIC_LEAD_MS ahead and never moves backward — a correction warps its
 * rate (0.55x–1.45x) until converged; paused, it glides to the target; a
 * jump of more than 1.5 s (a seek, a new track) snaps. `elapsedMs` is
 * capped at LYRIC_MAX_STEP_MS, so a stall can't fling it forward.
 */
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

/** The refusals that hold for the play state on screen. Spotify's `pausing`
 *  and `resuming` echo the state they were reported in — resuming is refused
 *  while playing, pausing while paused — so right after a play/pause, until
 *  the snapshot catches up with the optimistic state, they describe the old
 *  state and would refuse the very control the user now sees (resume right
 *  after pausing did nothing; seen natively 2026-10-25). Dropped until then.
 *  Memoized per reported object, so the effective view stays referentially
 *  stable for `useShallow`. */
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

/** Why `control` can't be used right now (a title for the disabled button),
 *  or null when it can. Restricted devices refuse every command; `disallows`
 *  is Spotify's per-action list for the current playback. */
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

/** Spotify's DJ plays as this playlist context. Only the DJ button
 *  (`play_dj`) starts it: Play resumes a DJ session but never starts one. */
export const DJ_CONTEXT = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";

/** The snapshot when it holds a session, else null. A client that stopped
 *  with nothing loaded still reports its device, paused, with no item: that
 *  is nothing playing. The DJ between songs has no item either, but keeps
 *  its context. */
export function liveState(s: PlaybackState | null): PlaybackState | null {
  return s && (s.item || s.is_playing || s.context?.uri === DJ_CONTEXT) ? s : null;
}
