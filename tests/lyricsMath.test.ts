import assert from "node:assert/strict";
import test from "node:test";
import { activeLineIndex, granularityOf } from "../src/ui/lyricsMath.ts";

const lyrics = {
  synced: true,
  word_synced: false,
  source: "test",
  lines: [0, 10_000, 20_000, 30_000].map((t) => ({ time_ms: t, text: `line ${t}`, words: null })),
};

test("B28: the frozen clock picks lines with the calibrated offset applied", () => {
  // The cached track stopped at 19.9s, just before line 2.
  const frozen = 19_900;
  assert.equal(activeLineIndex(lyrics, frozen), 1, "raw position: still on line 1");
  // A +200ms calibration (lyrics run late) crosses the boundary into line 2.
  assert.equal(activeLineIndex(lyrics, frozen + 200), 2);
  // A −10.1s calibration steps back across a boundary the other way.
  assert.equal(activeLineIndex(lyrics, frozen - 10_100), 0);
  // The stored position is unchanged by either.
  assert.equal(frozen, 19_900);
});

test("active line is −1 before the first timed line", () => {
  assert.equal(activeLineIndex(lyrics, -1), -1);
  assert.equal(activeLineIndex(lyrics, 0), 0);
});

test("granularity follows the data", () => {
  assert.equal(granularityOf(null), "none");
  assert.equal(granularityOf({ ...lyrics, lines: [] }), "none");
  assert.equal(granularityOf(lyrics), "line");
  assert.equal(granularityOf({ ...lyrics, synced: false }), "plain");
  assert.equal(
    granularityOf({
      ...lyrics,
      word_synced: true,
      lines: [{ time_ms: 0, text: "a b", words: [{ time_ms: 0, text: "a " }, { time_ms: 500, text: "b" }] }],
    }),
    "word",
  );
});
