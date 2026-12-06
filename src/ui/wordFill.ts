import type { LyricWord } from "../lib/types";

/** Half-width of the sweep edge's soft feather (px). */
export const FEATHER_PX = 16;
/** How long the last word takes when the source gives no line end. */
const LAST_WORD_MS = 600;

/** How far the sweep has reached along a word-synced line, in px along its
 *  text. Word k owns the span from `wordX[k]` to `wordX[k + 1]` (measured
 *  from the rendered glyphs; `words.length + 1` entries) and the edge
 *  crosses it linearly between the word's timestamp and the next one's —
 *  the last word ends at the line's `endMs`, or after LAST_WORD_MS. */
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

/** The two gradient stops (px from the start of one visual line's text)
 *  when the sweep has reached `local` px into that line of `width`: lit up
 *  to the first, dim from the second. The edge sits exactly on the sung
 *  position — lit text is never ahead of the singer, dim text never behind
 *  — and the feather narrows at the line's ends, so a line not reached yet
 *  is all dim and a finished one all lit, out to its italic overhangs
 *  (`pad` past either end). */
export function sweepStops(local: number, width: number, pad: number): [number, number] {
  const at = sweepCentre(local, width, pad);
  const f = sweepFeather(local, width);
  return [at - f, at + f];
}

/** The middle of `sweepStops`, without allocating (the sweep runs every
 *  frame): the sung position, or just past either end of the line. */
export function sweepCentre(local: number, width: number, pad: number): number {
  if (local <= 0) return -pad;
  if (local >= width) return width + pad;
  return local;
}

/** Half the distance between `sweepStops`: FEATHER_PX, narrowing to 0 at
 *  the line's ends. */
export function sweepFeather(local: number, width: number): number {
  if (local <= 0 || local >= width) return 0;
  return Math.min(FEATHER_PX, local, width - local);
}
