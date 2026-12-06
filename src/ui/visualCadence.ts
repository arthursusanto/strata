/**
 * A true 15Hz re-rasterizes the gradient-clipped line half again as often
 * and measured about +3 points of one core with word-synced lyrics.
 */
export const VISUAL_TICK_MS = 100;

export type SweepMode = "compositor" | "gradient" | "gradient60";

function readSweepMode(): SweepMode {
  try {
    const v = localStorage.getItem("strata.wordSweep");
    return v === "gradient" || v === "gradient60" ? v : "compositor";
  } catch {
    return "compositor";
  }
}

export const SWEEP_MODE: SweepMode = readSweepMode();
