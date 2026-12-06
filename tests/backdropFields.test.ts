import assert from "node:assert/strict";
import test from "node:test";
import {
  FIELD_FADE_MS,
  FIELD_SLOTS,
  fadeMix,
  levelSlots,
  luminance,
  shadeAurora,
  shadeMesh,
} from "../src/ui/backdropFields.ts";

const slots = (...colors: [number, number, number][]) => {
  const rgb = new Float32Array(FIELD_SLOTS * 3);
  for (let i = 0; i < FIELD_SLOTS; i++) rgb.set(colors[i % colors.length], i * 3);
  return rgb;
};
const W = 64;
const H = 36;
const shade = (fn: typeof shadeMesh, rgb: Float32Array, t = 0, w = W, h = H) => {
  const out = new Uint8ClampedArray(w * h * 4);
  fn(out, w, h, t, rgb);
  return out;
};

test("the palette cross-fade eases from 0 to 1 over FIELD_FADE_MS and holds", () => {
  assert.equal(fadeMix(-50), 0);
  assert.equal(fadeMix(0), 0);
  assert.equal(fadeMix(FIELD_FADE_MS / 2), 0.5);
  assert.equal(fadeMix(FIELD_FADE_MS), 1);
  assert.equal(fadeMix(Infinity), 1);
  let last = 0;
  for (let ms = 0; ms <= FIELD_FADE_MS; ms += 50) {
    assert.ok(fadeMix(ms) >= last);
    last = fadeMix(ms);
  }
});

for (const [name, fn] of [["mesh", shadeMesh], ["aurora", shadeAurora]] as const) {
  test(`${name}: a one-colour palette keeps its hue everywhere, opaque`, () => {
    const color: [number, number, number] = [200, 100, 50];
    const out = shade(fn, slots(color));
    for (let i = 0; i < out.length; i += 4) {
      assert.equal(out[i + 3], 255);
      // Only brightness varies: channels stay in the colour's proportions.
      const k = out[i] / color[0];
      assert.ok(Math.abs(out[i + 1] - color[1] * k) <= 1.5 && Math.abs(out[i + 2] - color[2] * k) <= 1.5, `pixel ${i / 4}`);
    }
  });

  test(`${name}: same time, same frame; time moves it`, () => {
    const rgb = slots([220, 40, 70], [40, 140, 220], [60, 180, 90], [240, 190, 60]);
    assert.deepEqual(shade(fn, rgb, 12.5), shade(fn, rgb, 12.5));
    assert.notDeepEqual(shade(fn, rgb, 12.5), shade(fn, rgb, 13.5));
  });

  test(`${name}: never brighter than its brightest colour`, () => {
    const rgb = slots([255, 255, 255]);
    const out = shade(fn, rgb, 3);
    for (let i = 0; i < out.length; i += 4) assert.ok(out[i] < 255, `pixel ${i / 4} clipped`);
  });

  test(`${name}: every palette colour leads somewhere in the field`, () => {
    const colors: [number, number, number][] = [[230, 30, 30], [30, 230, 30], [30, 30, 230], [230, 230, 30]];
    const out = shade(fn, slots(...colors), 0, 96, 54);
    const dominant = (r: number, g: number, b: number) => colors.findIndex(([cr, cg, cb]) => {
      const best = Math.min(...colors.map(([xr, xg, xb]) => (r / 255 - xr / 255) ** 2 + (g / 255 - xg / 255) ** 2 + (b / 255 - xb / 255) ** 2));
      return (r / 255 - cr / 255) ** 2 + (g / 255 - cg / 255) ** 2 + (b / 255 - cb / 255) ** 2 === best;
    });
    const seen = new Set<number>();
    for (let i = 0; i < out.length; i += 4) {
      const max = Math.max(out[i], out[i + 1], out[i + 2]);
      if (max < 40) continue; // dark sky
      seen.add(dominant(out[i] * 255 / max, out[i + 1] * 255 / max, out[i + 2] * 255 / max));
    }
    assert.deepEqual([...seen].sort(), [0, 1, 2, 3]);
  });
}

test("aurora: a dark sky overhead, light below it", () => {
  const out = shade(shadeAurora, slots([100, 180, 255]), 0, 96, 54);
  const rowMean = (j: number) => {
    let s = 0;
    for (let k = 0; k < 96; k++) s += out[(j * 96 + k) * 4 + 2];
    return s / 96;
  };
  const top = rowMean(0);
  let brightest = 0;
  for (let j = 0; j < 54; j++) brightest = Math.max(brightest, rowMean(j));
  assert.ok(top < brightest * 0.5, `top ${top} vs brightest row ${brightest}`);
});

test("levelling lifts a dark palette toward the floor, keeping its hue", () => {
  const dark = slots([14, 101, 139], [23, 104, 155]);
  const before = Array.from(dark);
  levelSlots(dark, "mesh", 0.28);
  const meanLum = (rgb: ArrayLike<number>) => {
    let s = 0;
    for (let i = 0; i < rgb.length; i += 3) s += luminance(rgb[i], rgb[i + 1], rgb[i + 2]);
    return s / (rgb.length / 3);
  };
  assert.ok(meanLum(dark) > meanLum(before), "lifted");
  assert.ok(meanLum(dark) < 0.185, "halfway, not past the floor");
  const k = dark[0] / before[0];
  for (let i = 0; i < dark.length; i++) assert.ok(Math.abs(dark[i] - before[i] * k) < 1e-3);
});

test("levelling leaves bright mesh palettes alone and scales aurora with luma", () => {
  const bright = slots([240, 200, 60], [230, 180, 50]);
  const mesh = new Float32Array(bright);
  levelSlots(mesh, "mesh", 0.7);
  assert.deepEqual(mesh, bright);
  const dusk = new Float32Array(bright);
  const night = new Float32Array(bright);
  levelSlots(dusk, "aurora", 1);
  levelSlots(night, "aurora", 0);
  assert.ok(dusk[2] > bright[2] && night[2] < bright[2]);
  for (const v of dusk) assert.ok(v <= 255);
});

test("levelling a black palette is a no-op, not NaN", () => {
  const black = slots([0, 0, 0]);
  levelSlots(black, "aurora", 0.5);
  assert.ok(black.every((v) => v === 0));
});
