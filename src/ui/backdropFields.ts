// Album-coloured backdrop fields: a living mesh gradient and aurora ribbons.
// Each frame is shaded per pixel into a tiny canvas that the window stretches
// under the wash's 46px blur, so the field only ever needs a few thousand
// pixels. Pure math (no DOM), so the shading is unit-testable; Backdrop.tsx
// owns the canvas, the clock and the gates.

export type FieldKind = "mesh" | "aurora";

/** Colour slots per field, filled from the palette swatches in order and
 *  cycled (the lead swatch, the cover's dominant family, comes round twice). */
export const FIELD_SLOTS = 6;

/** Internal canvas width. The wash blur erases anything finer, so more
 *  pixels would only cost shading time. Height follows the window aspect. */
export const FIELD_WIDTH: Record<FieldKind, number> = { mesh: 64, aurora: 96 };

/** Track-change cross-fade between palettes. */
export const FIELD_FADE_MS = 1500;

/** Cross-fade progress (eased, 0..1) `elapsed` ms after a palette change. */
export function fadeMix(elapsed: number): number {
  const t = Math.min(Math.max(elapsed / FIELD_FADE_MS, 0), 1);
  return t * t * (3 - 2 * t);
}

/** Relative luminance (0..1) of one 0..255 sRGB colour. */
export function luminance(r: number, g: number, b: number): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** Mean slot luminance a palette is lifted toward when it is darker. */
const LIFT_FLOOR = 0.185;

/**
 * Level a palette's slot colours in place for `kind`, once per palette
 * change (never per frame), so the cross-fade carries it too. Hue and
 * saturation are kept; only brightness moves.
 *  - A dark palette is lifted: the extractor keeps a deep cover's swatches
 *    deep, and a field made of nothing but those reads as murk where ink's
 *    grey ground keeps them glowing. Brighter palettes are untouched.
 *  - Aurora follows the cover's luma (0..1) the way ink's ground does: a
 *    night sky for a dark cover, dusk for a bright one.
 */
export function levelSlots(rgb: Float32Array, kind: FieldKind, luma: number): void {
  let sum = 0;
  for (let i = 0; i < rgb.length; i += 3) sum += luminance(rgb[i], rgb[i + 1], rgb[i + 2]);
  const mean = sum / (rgb.length / 3);
  let scale = 1;
  // Halfway (in log terms) to the floor, at most 2.5x the light; sRGB values
  // scale by about the 1/2.2 power of the luminance factor.
  if (mean > 0 && mean < LIFT_FLOOR) scale = Math.min(Math.sqrt(LIFT_FLOOR / mean), 2.5) ** (1 / 2.2);
  if (kind === "aurora") scale *= 0.85 + 0.3 * luma;
  for (let i = 0; i < rgb.length; i++) rgb[i] = Math.min(255, rgb[i] * scale);
}

const TAU = Math.PI * 2;

// ---- Mesh: colour points wandering slowly, blended into one gradient ------

/** x/y: home (fractions of the window); ax/ay: wander; px/py: wander
 *  periods in seconds at speed 1; ph: phase; tone: brightness of the point's
 *  colour, so a one-family cover still gets light and shade. Homes sit near
 *  the corners and edges so the whole window is always covered. */
const MESH_POINTS = [
  { x: 0.14, y: 0.2, ax: 0.13, ay: 0.16, px: 31, py: 23, ph: 0, tone: 1.25 },
  { x: 0.84, y: 0.16, ax: 0.12, ay: 0.14, px: 27, py: 37, ph: 1.7, tone: 0.6 },
  { x: 0.52, y: 0.5, ax: 0.2, ay: 0.18, px: 41, py: 29, ph: 3.1, tone: 1 },
  { x: 0.1, y: 0.86, ax: 0.12, ay: 0.12, px: 35, py: 25, ph: 4.4, tone: 0.7 },
  { x: 0.9, y: 0.82, ax: 0.14, ay: 0.12, px: 23, py: 33, ph: 2.3, tone: 1.2 },
  { x: 0.44, y: 0.06, ax: 0.18, ay: 0.08, px: 45, py: 21, ph: 5.2, tone: 0.55 },
];
/** Kernel tightness: the nearest point holds most of its region and hands
 *  over to its neighbours across a wide, smooth seam. */
const MESH_SHARPNESS = 40;
/** Overall level against the dark frame: keeps lyrics as legible as ink. */
const MESH_GAIN = 0.61;

const meshX = new Float64Array(MESH_POINTS.length);
const meshY = new Float64Array(MESH_POINTS.length);

/** Shade the mesh at time `t` (seconds of motion) into RGBA `out` (w×h).
 *  `rgb`: FIELD_SLOTS colours, 0..255 triplets. */
export function shadeMesh(out: Uint8ClampedArray, w: number, h: number, t: number, rgb: Float32Array): void {
  const n = MESH_POINTS.length;
  const aspect = h / w;
  for (let i = 0; i < n; i++) {
    const p = MESH_POINTS[i];
    meshX[i] = p.x + p.ax * Math.sin((TAU * t) / p.px + p.ph);
    meshY[i] = (p.y + p.ay * Math.sin((TAU * t) / p.py + p.ph * 1.3)) * aspect;
  }
  let o = 0;
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / w; // width units, so distances are isotropic
    for (let k = 0; k < w; k++) {
      const x = (k + 0.5) / w;
      let sum = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = 0; i < n; i++) {
        const dx = x - meshX[i];
        const dy = y - meshY[i];
        const q = 1 / (1 + (dx * dx + dy * dy) * MESH_SHARPNESS);
        const wt = q * q;
        const tw = wt * MESH_POINTS[i].tone;
        const c = (i % FIELD_SLOTS) * 3;
        sum += wt;
        r += tw * rgb[c];
        g += tw * rgb[c + 1];
        b += tw * rgb[c + 2];
      }
      const s = MESH_GAIN / sum;
      out[o] = r * s;
      out[o + 1] = g * s;
      out[o + 2] = b * s;
      out[o + 3] = 255;
      o += 4;
    }
  }
}

// ---- Aurora: luminous ribbons waving across a dark, cover-tinted sky ------

/** y: ribbon home (fraction of height); a1/l1/s1 and a2/l2/s2: two waves
 *  (amplitude, wavelength in widths, period in s, the second travelling the
 *  other way); rise/fall: glow above/below the bright lower edge (fractions
 *  of height); patch: wavelength of the slow brightness patches along it;
 *  gain: peak strength; slot: palette colour. */
const RIBBONS = [
  { y: 0.3, a1: 0.07, l1: 1.3, s1: 29, a2: 0.03, l2: 0.45, s2: 13, rise: 0.34, fall: 0.07, patch: 0.8, gain: 1, ph: 0, slot: 0 },
  { y: 0.52, a1: 0.06, l1: 1.1, s1: 37, a2: 0.025, l2: 0.38, s2: 17, rise: 0.28, fall: 0.06, patch: 0.65, gain: 0.9, ph: 2.1, slot: 1 },
  { y: 0.72, a1: 0.08, l1: 1.6, s1: 31, a2: 0.03, l2: 0.5, s2: 11, rise: 0.3, fall: 0.08, patch: 0.9, gain: 0.95, ph: 4.2, slot: 2 },
  { y: 0.9, a1: 0.05, l1: 1.2, s1: 43, a2: 0.02, l2: 0.33, s2: 19, rise: 0.26, fall: 0.06, patch: 0.7, gain: 0.85, ph: 1.3, slot: 3 },
];
/** Sky level (fraction of the lead colour): dark overhead, a glow below.
 *  Kept low so the ribbons, not the sky, carry the album's colours. */
const SKY_TOP = 0.08;
const SKY_BOTTOM = 0.2;
const AURORA_GAIN = 0.96;

const ribbonY = new Float64Array(RIBBONS.length * 512);
const ribbonA = new Float64Array(RIBBONS.length * 512);

/** Shade the aurora at time `t` into RGBA `out` (w×h, w ≤ 512). Each ribbon
 *  lays its own colour over what is beneath it, so its bright edge is the
 *  swatch itself: screening light onto the tinted sky shifted the hues (a
 *  green ribbon over a gold sky came out chartreuse). */
export function shadeAurora(out: Uint8ClampedArray, w: number, h: number, t: number, rgb: Float32Array): void {
  const n = RIBBONS.length;
  // Per column: each ribbon's lower edge and its local strength.
  for (let k = 0; k < w; k++) {
    const x = (k + 0.5) / w;
    for (let i = 0; i < n; i++) {
      const rb = RIBBONS[i];
      const wave =
        rb.a1 * Math.sin(TAU * (x / rb.l1 + t / rb.s1) + rb.ph) +
        rb.a2 * Math.sin(TAU * (x / rb.l2 - t / rb.s2) + rb.ph * 1.7);
      const drift = 0.03 * Math.sin((TAU * t) / (rb.s1 * 2.3) + rb.ph);
      ribbonY[i * w + k] = rb.y + wave + drift;
      ribbonA[i * w + k] =
        rb.gain * (0.55 + 0.45 * Math.sin(TAU * (x / rb.patch - t / (rb.s1 * 0.8)) + rb.ph * 2.3));
    }
  }
  let o = 0;
  for (let j = 0; j < h; j++) {
    const y = (j + 0.5) / h;
    const sky = SKY_TOP + (SKY_BOTTOM - SKY_TOP) * y;
    for (let k = 0; k < w; k++) {
      let r = rgb[0] * sky;
      let g = rgb[1] * sky;
      let b = rgb[2] * sky;
      for (let i = 0; i < n; i++) {
        const d = ribbonY[i * w + k] - y; // > 0: above the lower edge
        const rb = RIBBONS[i];
        const f = d >= 0 ? 1 - d / rb.rise : 1 + d / rb.fall;
        if (f <= 0) continue;
        const a = f * f * ribbonA[i * w + k];
        const c = (rb.slot % FIELD_SLOTS) * 3;
        r += (rgb[c] - r) * a;
        g += (rgb[c + 1] - g) * a;
        b += (rgb[c + 2] - b) * a;
      }
      out[o] = r * AURORA_GAIN;
      out[o + 1] = g * AURORA_GAIN;
      out[o + 2] = b * AURORA_GAIN;
      out[o + 3] = 255;
      o += 4;
    }
  }
}

export const shadeField: Record<FieldKind, typeof shadeMesh> = { mesh: shadeMesh, aurora: shadeAurora };
