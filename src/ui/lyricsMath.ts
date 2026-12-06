// Pure lyric timing helpers (no React, no IPC — unit-testable under Node).
// Granularity is derived from the data per the contract: word_synced /
// line.words → word, synced → line, lines without timing → plain, null → none.

import type { Lyrics } from "../lib/types";

export type LyricsGranularity = "word" | "line" | "plain" | "none";

export function granularityOf(ly: Lyrics | null): LyricsGranularity {
  if (!ly || ly.lines.length === 0) return "none";
  if (ly.word_synced && ly.lines.some((l) => l.words && l.words.length > 0)) return "word";
  if (ly.synced) return "line";
  return "plain";
}

/** Index of the line whose time has passed at `positionMs` (−1 before first). */
export function activeLineIndex(ly: Lyrics, positionMs: number): number {
  let lo = 0;
  let hi = ly.lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = ly.lines[mid].time_ms;
    if (t != null && t <= positionMs) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** For a word-synced line: how many words have been sung, and which is current. */
export function wordProgress(
  words: { time_ms: number }[],
  positionMs: number,
): { sung: number; current: number } {
  let sung = 0;
  for (let i = 0; i < words.length; i++) {
    if (words[i].time_ms <= positionMs) sung = i + 1;
    else break;
  }
  return { sung, current: sung - 1 };
}
