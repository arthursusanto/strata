/**
 * The previous lyric clock cadence (~10Hz), kept for the "gradient" sweep
 * below. It runs on the frame clock (frameClock.ts) with the backdrop
 * field, so its updates share the field's compositor frames.
 *
 * This is about the rate the word fill effectively had before the frame
 * clock: the old 67ms timer's publish threshold skipped every other tick, so
 * a native count found steps of 67 and ~130ms (~10 updates/s within a line;
 * docs/PERFORMANCE_QA_2026-10-25.md). A true 15Hz re-rasterizes the
 * gradient-clipped line half again as often and measured about +3 points of
 * one core with word-synced lyrics.
 */
export const VISUAL_TICK_MS = 100;

/**
 * How the word fill is drawn (WordFillLine), read once at startup from
 * localStorage "strata.wordSweep", so a native pass can compare the
 * techniques on one build (set the key, then reload or restart):
 *
 *  - "compositor" (default): the edge slides composited windows over
 *    stacked dim and lit copies of the line, on every field frame (~60Hz);
 *    no text is re-rasterized while it moves.
 *  - "gradient": the previous technique — one gradient-clipped span per
 *    visual line, its gradient rewritten (and the glowing text
 *    re-rasterized) on every ~10Hz tick.
 *  - "gradient60": the previous technique on every field frame, for
 *    reference only.
 */
export type SweepMode = "compositor" | "gradient" | "gradient60";

function readSweepMode(): SweepMode {
  try {
    const v = localStorage.getItem("strata.wordSweep");
    return v === "gradient" || v === "gradient60" ? v : "compositor";
  } catch {
    return "compositor"; // no storage (unit tests under Node)
  }
}

export const SWEEP_MODE: SweepMode = readSweepMode();
