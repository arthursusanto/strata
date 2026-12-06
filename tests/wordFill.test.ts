import assert from "node:assert/strict";
import test from "node:test";
import { FEATHER_PX, sweepPx, sweepStops } from "../src/ui/wordFill.ts";

// Richsync shape: the space is a timed entry of its own. Measured glyph x:
// "red" is narrow, "blue" wide — the sweep follows pixels, not characters.
const words = [
  { time_ms: 1_000, text: "red" },
  { time_ms: 1_400, text: " " },
  { time_ms: 2_000, text: "blue" },
];
const wordX = [0, 30, 38, 110];

test("the sweep follows each word's measured extent in its own time", () => {
  assert.equal(sweepPx(words, wordX, 0), 0, "before the first word");
  assert.equal(sweepPx(words, wordX, 1_000), 0);
  assert.equal(sweepPx(words, wordX, 1_200), 15, "halfway through 'red'");
  assert.equal(sweepPx(words, wordX, 1_700), 34, "halfway through the space");
  assert.equal(sweepPx(words, wordX, 2_000), 38, "'blue' begins");
});

test("the last word ends at the line's end time, or after 600 ms", () => {
  assert.equal(sweepPx(words, wordX, 2_100, 2_200), 74, "halfway at the real end");
  assert.equal(sweepPx(words, wordX, 2_300, 2_200), 110);
  assert.equal(sweepPx(words, wordX, 2_300), 74, "halfway through the 600 ms guess");
  assert.equal(sweepPx(words, wordX, 2_300, 1_500), 74, "an end before the word is ignored");
});

test("the sweep never moves backward, even on out-of-order timestamps", () => {
  // Real richsync data has 1 ms inversions (a space timed after its word).
  const odd = [
    { time_ms: 0, text: "a" },
    { time_ms: 300, text: " " },
    { time_ms: 299, text: "b" },
  ];
  let last = -Infinity;
  for (let t = 0; t <= 1_200; t += 7) {
    const px = sweepPx(odd, [0, 10, 14, 24], t, 1_000);
    assert.ok(px >= last, `moved back at ${t} ms: ${last} -> ${px}`);
    last = px;
  }
});

test("a visual line is all dim before the edge and all lit after it", () => {
  assert.deepEqual(sweepStops(0, 200, 6), [-6, -6]);
  assert.deepEqual(sweepStops(-50, 200, 6), [-6, -6]);
  assert.deepEqual(sweepStops(200, 200, 6), [206, 206]);
  assert.deepEqual(sweepStops(450, 200, 6), [206, 206]);
});

test("the edge sits on the sung position with a feather that narrows at the ends", () => {
  assert.deepEqual(sweepStops(100, 200, 6), [100 - FEATHER_PX, 100 + FEATHER_PX]);
  assert.deepEqual(sweepStops(5, 200, 6), [0, 10]);
  assert.deepEqual(sweepStops(196, 200, 6), [192, 200]);
});
