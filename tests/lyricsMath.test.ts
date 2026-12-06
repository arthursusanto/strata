import assert from "node:assert/strict";
import test from "node:test";
import { activeLineIndex, granularityOf } from "../src/ui/lyricsMath.ts";

const lyrics = {
  synced: true,
  word_synced: false,
  source: "test",
  lines: [0, 10_000, 20_000, 30_000].map((t) => ({ time_ms: t, text: `line ${t}`, words: null })),
};

test("the active line is the last one that has started", () => {
  assert.equal(activeLineIndex(lyrics, -1), -1);
  assert.equal(activeLineIndex(lyrics, 0), 0);
  assert.equal(activeLineIndex(lyrics, 19_999), 1);
  assert.equal(activeLineIndex(lyrics, 20_000), 2);
  assert.equal(activeLineIndex(lyrics, 99_000), 3);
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
