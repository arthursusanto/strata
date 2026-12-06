import type { LyricWord } from "../lib/types";

export const FEATHER_PX = 16;
const LAST_WORD_MS = 600;

/** `wordX` has `words.length + 1` entries: word k spans `wordX[k]` to
 *  `wordX[k + 1]`. */
export function sweepPx(
  words: LyricWord[],
  wordX: number[],
  positionMs: number,
  endMs?: number | null,
): number {
  let sung = 0;
  while (sung < words.length && words[sung].time_ms <= positionMs) sung++;
  if (sung === 0) return 0;
  const start = words[sung - 1].time_ms;
  const next =
    words[sung]?.time_ms ?? (endMs != null && endMs > start ? endMs : start + LAST_WORD_MS);
  const within = Math.min(Math.max((positionMs - start) / (next - start), 0), 1);
  const from = wordX[sung - 1] ?? 0;
  return from + within * ((wordX[sung] ?? from) - from);
}

export function sweepStops(local: number, width: number, pad: number): [number, number] {
  const at = sweepCentre(local, width, pad);
  const f = sweepFeather(local, width);
  return [at - f, at + f];
}

/** The middle of `sweepStops`, without allocating: the sweep runs every
 *  frame. */
export function sweepCentre(local: number, width: number, pad: number): number {
  if (local <= 0) return -pad;
  if (local >= width) return width + pad;
  return local;
}

export function sweepFeather(local: number, width: number): number {
  if (local <= 0 || local >= width) return 0;
  return Math.min(FEATHER_PX, local, width - local);
}
