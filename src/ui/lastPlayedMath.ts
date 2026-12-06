import type { PlaybackState } from "../lib/types";

export function shouldPersistLastPlayed(args: {
  uri: string;
  lastUri: string | null;
  playing: boolean;
  lastPlaying: boolean | null;
  sessionEnded: boolean;
  elapsedSinceWriteMs: number;
}): boolean {
  return (
    args.uri !== args.lastUri ||
    args.playing !== args.lastPlaying ||
    args.sessionEnded ||
    args.elapsedSinceWriteMs >= 5000
  );
}

export function cachedProgressMs(args: {
  progressMs: number;
  durationMs: number;
  playing: boolean;
  sessionEnded: boolean;
  elapsedSinceSnapshotMs: number;
}): number {
  const projected =
    args.progressMs + (args.sessionEnded && args.playing ? args.elapsedSinceSnapshotMs : 0);
  return Math.min(Math.max(projected, 0), args.durationMs);
}

/**
 * Where a revive starts the remembered track: where it left off, or from the
 * top when that was its opening seconds or its last ones (a song that just
 * ended, like the one before the DJ started talking, shouldn't play its
 * tail).
 */
export function revivePositionMs(progressMs: number, durationMs: number): number | undefined {
  return progressMs > 5000 && progressMs < durationMs - 10_000 ? Math.round(progressMs) : undefined;
}

/**
 * What a revive sees after asking the device to resume its own session:
 * the remembered session playing ("resumed": its track, or its context —
 * the DJ talking between songs reports no track), loaded but paused
 * ("loaded": a resume finishes the job), something else playing ("other":
 * Spotify picked what plays), or nothing yet ("none").
 */
export function reviveOutcome(
  state: Pick<PlaybackState, "is_playing" | "item" | "context"> | null,
  trackUri: string,
  contextUri: string | null,
): "resumed" | "loaded" | "other" | "none" {
  if (!state) return "none";
  const same = state.item?.uri === trackUri || (contextUri != null && state.context?.uri === contextUri);
  if (same) return state.is_playing ? "resumed" : "loaded";
  return state.is_playing ? "other" : "none";
}

/**
 * The context a revive's explicit start (the session itself is gone)
 * restarts the remembered track in, or null for the track's own album. Only
 * contexts that take a track offset (albums, playlists, Liked Songs as the
 * user's collection; an artist context rejects one with a 400), and never
 * the DJ: starting its playlist is what the DJ button does, a fresh DJ that
 * talks and picks new music, not the session that was paused.
 */
export function reviveContext(contextUri: string | null, djContext: string): string | null {
  if (!contextUri || contextUri === djContext) return null;
  return /^spotify:(album:|playlist:|user:[^:]+:collection$)/.test(contextUri) ? contextUri : null;
}
