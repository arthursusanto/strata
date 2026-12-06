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

export function revivePositionMs(progressMs: number, durationMs: number): number | undefined {
  return progressMs > 5000 && progressMs < durationMs - 10_000 ? Math.round(progressMs) : undefined;
}

/** The context counts too: the DJ talking between songs reports no track. */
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
 * Only contexts that take a track offset (an artist context rejects one with
 * a 400), and never the DJ: starting its playlist is a fresh DJ, not the
 * session that was paused.
 */
export function reviveContext(contextUri: string | null, djContext: string): string | null {
  if (!contextUri || contextUri === djContext) return null;
  return /^spotify:(album:|playlist:|user:[^:]+:collection$)/.test(contextUri) ? contextUri : null;
}
