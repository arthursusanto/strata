import type { Lyrics } from "../lib/types";

export type LyricsGranularity = "word" | "line" | "plain" | "none";

export function granularityOf(ly: Lyrics | null): LyricsGranularity {
  if (!ly || ly.lines.length === 0) return "none";
  if (ly.word_synced && ly.lines.some((l) => l.words && l.words.length > 0)) return "word";
  if (ly.synced) return "line";
  return "plain";
}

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
