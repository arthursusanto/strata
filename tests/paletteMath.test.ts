import assert from "node:assert/strict";
import test from "node:test";
import {
  hueDistance,
  hueFromVector,
  inHueFamily,
  normalizeHue,
  paletteFromPixels,
} from "../src/ui/paletteMath.ts";
import { cachedProgressMs, shouldPersistLastPlayed } from "../src/ui/lastPlayedMath.ts";

function vector(...degrees: number[]): [number, number] {
  let sin = 0;
  let cos = 0;
  for (const degree of degrees) {
    const radians = degree * Math.PI / 180;
    sin += Math.sin(radians);
    cos += Math.cos(radians);
  }
  return [sin, cos];
}

test("red hues average across the 360 degree boundary", () => {
  const [sin, cos] = vector(350, 355, 5, 10);
  const hue = hueFromVector(sin, cos, 199);
  assert.ok(hue < 1 || hue > 359, `expected red, received ${hue}`);
});

test("opposing hues use the supplied fallback", () => {
  const [sin, cos] = vector(0, 180);
  assert.equal(hueFromVector(sin, cos, 42), 42);
});

test("circular averaging is correct around the full hue wheel", () => {
  for (let center = 0; center < 360; center += 15) {
    const [sin, cos] = vector(center - 8, center - 3, center + 3, center + 8);
    const actual = hueFromVector(sin, cos, 199);
    assert.ok(
      hueDistance(actual, center) < 1e-9,
      `expected ${center} degrees, received ${actual}`,
    );
  }
});

test("analogous padding stays near every base color", () => {
  for (let base = 0; base < 360; base += 15) {
    for (const offset of [5, -5, 9, -9]) {
      assert.equal(hueDistance(base, normalizeHue(base + offset)), Math.abs(offset));
    }
  }
});

test("dominant families reject unrelated accents for every base color", () => {
  for (let base = 0; base < 360; base += 15) {
    assert.ok(inHueFamily(base, normalizeHue(base + 24)));
    assert.ok(inHueFamily(base, normalizeHue(base - 24)));
    assert.ok(!inHueFamily(base, normalizeHue(base + 25)));
    assert.ok(!inHueFamily(base, normalizeHue(base + 90)));
    assert.ok(!inHueFamily(base, normalizeHue(base + 180)));
  }
});

// ---- Cover edge cases (docs/PALETTE_EDGE_CASES_2026-10-26.md) -------------
// Synthetic 40×40 covers, the size palette.ts samples: `regions` fill the
// pixels in order, each taking its share; the last one takes any remainder.
type Rgb = [number, number, number];
function palette(...regions: [Rgb, number][]) {
  const n = 1600;
  const data = new Uint8ClampedArray(n * 4);
  let p = 0;
  regions.forEach(([rgb, share], i) => {
    const end = i === regions.length - 1 ? n : Math.min(n, p + Math.round(share * n));
    for (; p < end; p++) data.set([...rgb, 255], p * 4);
  });
  const result = paletteFromPixels(data, n);
  const sw = result.swatches.map((css) => {
    const m = /^hsl\(([\d.]+) (\d+)% (\d+)%\)$/.exec(css);
    assert.ok(m, css);
    return { h: Number(m[1]), s: Number(m[2]) / 100, l: Number(m[3]) / 100 };
  });
  return { ...result, sw };
}
const silver = (p: ReturnType<typeof palette>) =>
  p.sat === 0 && p.sw.every((s) => s.h === 216 && s.s <= 0.1);
const hasHue = (p: ReturnType<typeof palette>, hue: number) =>
  p.sw.some((s) => hueDistance(s.h, hue) <= 24);

test("tinted white paper is neutral, not a vivid swatch", () => {
  // Cream paper read HSL s = 0.43 and became a gold room; Rumours' ivory
  // (255,252,233) reads s = 1.0 and became vivid yellow.
  for (const paper of [[246, 241, 230], [255, 252, 233], [238, 242, 247]] as Rgb[]) {
    const p = palette([paper, 0.85], [[60, 60, 64], 0.15]);
    assert.ok(silver(p), `${paper}: ${p.swatches.join(" ")}`);
  }
});

test("light pastels keep their colour", () => {
  const pink = palette([[250, 190, 215], 1]);
  assert.ok(hueDistance(pink.hue, 334) < 10 && pink.sw[0].s >= 0.6, pink.swatches.join(" "));
  const lavender = palette([[236, 230, 242], 0.6], [[200, 168, 224], 0.25], [[245, 201, 184], 0.15]);
  assert.ok(hasHue(lavender, 272) && lavender.sw[0].s >= 0.45, lavender.swatches.join(" "));
});

test("stray noise in a black cover is greyscale", () => {
  // Two noisy teal pixels made Metallica's black album a vivid teal room.
  const p = palette([[8, 8, 8], 0.99875], [[8, 32, 44], 1]);
  assert.ok(silver(p), p.swatches.join(" "));
});

test("a small real feature on black still colours the palette", () => {
  const p = palette([[8, 8, 8], 0.98], [[224, 38, 43], 1]);
  assert.ok(!silver(p) && hueDistance(p.hue, 358) < 10, p.swatches.join(" "));
});

test("a dominant family keeps a second colour that holds a real share", () => {
  const twoTone = palette([[23, 143, 138], 0.6], [[232, 116, 44], 1]);
  assert.ok(hueDistance(twoTone.sw[0].h, 177) < 10, twoTone.swatches.join(" "));
  assert.ok(hasHue(twoTone, 23), `orange dropped: ${twoTone.swatches.join(" ")}`);
  // Pink and cyan discs on a near-black violet field were both dropped.
  const neon = palette([[18, 10, 36], 0.64], [[255, 47, 179], 0.18], [[34, 224, 255], 1]);
  assert.ok(hasHue(neon, 322) && hasHue(neon, 189), neon.swatches.join(" "));
});

test("a minor accent stays out of a dominant family, which keeps its depth", () => {
  const p = palette([[18, 30, 74], 0.92], [[240, 130, 40], 1]);
  assert.ok(!hasHue(p, 28), `minor orange leaked: ${p.swatches.join(" ")}`);
  assert.ok(hueDistance(p.hue, 226) < 6 && p.sw[0].s >= 0.75 && p.sw[0].l <= 0.32, p.swatches.join(" "));
});

test("a greyscale cover stays silver", () => {
  const p = palette([[30, 30, 30], 0.3], [[128, 128, 128], 0.4], [[225, 225, 225], 1]);
  assert.ok(silver(p), p.swatches.join(" "));
});

const cacheWrite = {
  uri: "spotify:track:test",
  lastUri: "spotify:track:test",
  playing: true,
  lastPlaying: true,
  sessionEnded: false,
  elapsedSinceWriteMs: 1000,
};

test("pause transitions persist immediately inside the refresh interval", () => {
  assert.ok(shouldPersistLastPlayed({ ...cacheWrite, playing: false }));
});

test("steady playback remains limited to one cache write per five seconds", () => {
  assert.equal(shouldPersistLastPlayed(cacheWrite), false);
  assert.ok(shouldPersistLastPlayed({ ...cacheWrite, elapsedSinceWriteMs: 5000 }));
});

test("session retirement preserves the last interpolated position", () => {
  assert.ok(shouldPersistLastPlayed({ ...cacheWrite, sessionEnded: true }));
  assert.equal(
    cachedProgressMs({
      progressMs: 42_000,
      durationMs: 180_000,
      playing: true,
      sessionEnded: true,
      elapsedSinceSnapshotMs: 2750,
    }),
    44_750,
  );
});

test("paused cached positions do not advance", () => {
  assert.equal(
    cachedProgressMs({
      progressMs: 42_000,
      durationMs: 180_000,
      playing: false,
      sessionEnded: true,
      elapsedSinceSnapshotMs: 2750,
    }),
    42_000,
  );
});
