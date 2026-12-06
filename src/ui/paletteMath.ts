export function normalizeHue(hue: number): number {
  return ((hue % 360) + 360) % 360;
}

export function hueDistance(a: number, b: number): number {
  const distance = Math.abs(normalizeHue(a) - normalizeHue(b));
  return distance > 180 ? 360 - distance : distance;
}

function inHueFamily(center: number, candidate: number, radius = 24): boolean {
  return hueDistance(center, candidate) <= radius;
}

export function hueFromVector(sinSum: number, cosSum: number, fallback: number): number {
  if (Math.abs(sinSum) < 1e-9 && Math.abs(cosSum) < 1e-9) return normalizeHue(fallback);
  const degrees = Math.atan2(sinSum, cosSum) * 180 / Math.PI;
  return normalizeHue(degrees);
}

export type Hsl = { h: number; s: number; l: number };

export const DEFAULT_HUE = 199; // #5ecdff

/** OKLCH chroma: ivory, cream and cool-white paper sit at 0.01–0.025,
 *  pastels at 0.04 and up. */
const MIN_LIGHT_CHROMA = 0.03;
const MIN_VOTE_SHARE = 0.002;
const MINOR_SHARE = 0.15;

export type CoverPalette = {
  hue: number;
  sat: number;
  luma: number;
  swatches: string[];
};

export function paletteFromPixels(data: ArrayLike<number>, count: number): CoverPalette {
  // Two tallies per hue bucket, vibrancy and area mass: vibrancy alone lost
  // dark dominant fields (an 80% deep-blue cover scored a tenth of a vote per
  // pixel and a small bright accent won the room).
  const B = 36;
  const buckets = new Array(B).fill(0);
  const hueSums = new Array(B).fill(0);
  const satSums = new Array(B).fill(0);
  const litSums = new Array(B).fill(0);
  const mass = new Array(B).fill(0);
  const hueSinMass = new Array(B).fill(0);
  const hueCosMass = new Array(B).fill(0);
  const satMass = new Array(B).fill(0);
  const litMass = new Array(B).fill(0);
  let colored = 0;
  const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
  let lumaSum = 0;
  for (let i = 0; i < count * 4; i += 4) {
    const r = data[i] / 255;
    const g = data[i + 1] / 255;
    const bl = data[i + 2] / 255;
    lumaSum += 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    const { h, s, l } = rgbToHsl(r, g, bl);
    // HSL saturation divides chroma by 1 - |2l - 1|, so near white it
    // explodes: ivory paper (255,252,233) reads s = 1.0. Light pixels must
    // carry visible perceptual chroma to vote.
    if (l > 0.5 && okChroma(r, g, bl) < MIN_LIGHT_CHROMA) continue;
    const b = Math.floor(h / (360 / B)) % B;
    if (s > 0.12 && l > 0.06 && l < 0.94) {
      colored++;
      mass[b]++;
      const radians = h * Math.PI / 180;
      hueSinMass[b] += Math.sin(radians);
      hueCosMass[b] += Math.cos(radians);
      satMass[b] += s;
      litMass[b] += l;
    }
    const window = clamp01((l - 0.08) / 0.22) * clamp01((0.97 - l) / 0.12);
    const score = Math.pow(s, 1.3) * window;
    if (score < 0.02) continue;
    buckets[b] += score;
    hueSums[b] += h * score;
    satSums[b] += s * score;
    litSums[b] += l * score;
  }
  const luma = lumaSum / count;

  const order = buckets
    .map((score, b) => ({ score, b }))
    .filter((x) => x.score > 0)
    .sort((a, z) => z.score - a.score);
  const votes = buckets.reduce((sum, score) => sum + score, 0);
  if (votes < count * MIN_VOTE_SHARE) {
    // A few stray votes are greyscale too: JPEG noise in a black cover (one
    // pixel, 0.03 votes) would paint the whole app vivid teal. A real
    // feature, however small, votes hundreds of times more.
    const base = Math.min(Math.max(luma, 0.35), 0.7);
    const silver = [0, -0.08, 0.06, -0.14].map((d, i) =>
      hsl({
        h: 216,
        s: 0.07 + (i % 2) * 0.03,
        l: Math.min(Math.max(base + d, 0.3), 0.75),
      }),
    );
    return { hue: DEFAULT_HUE, sat: 0, luma, swatches: silver };
  }

  // A navy field drifts across 2–3 adjacent 10° buckets and fragments its
  // vote, so each bucket is smoothed with its neighbors.
  const famMass = (b: number) => mass[(b + B - 1) % B] + mass[b] + mass[(b + 1) % B];
  let massB = 0;
  for (let b = 1; b < B; b++) if (famMass(b) > famMass(massB)) massB = b;
  const massShare = colored > 0 ? famMass(massB) / colored : 0;
  const areaShare = colored / count;
  const massDominant = areaShare > 0.25 && massShare > 0.55 && famMass(massB) >= 30;

  const famAvg = (sums: number[]) => {
    const m = famMass(massB);
    return (
      (sums[(massB + B - 1) % B] + sums[massB] + sums[(massB + 1) % B]) / Math.max(m, 1)
    );
  };

  const hue = massDominant
    ? hueFromVector(
        hueSinMass[(massB + B - 1) % B] + hueSinMass[massB] + hueSinMass[(massB + 1) % B],
        hueCosMass[(massB + B - 1) % B] + hueCosMass[massB] + hueCosMass[(massB + 1) % B],
        massB * (360 / B),
      )
    : hueSums[order[0].b] / buckets[order[0].b];
  const sat = massDominant ? famAvg(satMass) : satSums[order[0].b] / buckets[order[0].b];
  const conf = clamp01((sat - 0.08) / 0.3);
  const sFloor = 0.1 + conf * 0.15;
  const lLo = 0.42 + luma * 0.14;
  const lHi = 0.6 + luma * 0.12;

  const floor = order[0].score * 0.22;
  const picked: Hsl[] = [];
  if (massDominant) {
    picked.push({
      h: hue,
      s: Math.min(Math.max(famAvg(satMass) * 1.3, sFloor), 0.95),
      l: Math.min(Math.max(famAvg(litMass), 0.3), lHi),
    });
  }
  for (const { b, score } of order) {
    if (score < floor) break;
    const h = hueSums[b] / buckets[b];
    if (massDominant && !inHueFamily(hue, h) && famMass(b) < colored * MINOR_SHARE) continue;
    if (picked.some((p) => hueDistance(p.h, h) < 24)) continue;
    picked.push({
      h,
      s: Math.min(Math.max((satSums[b] / buckets[b]) * 1.3, sFloor), 0.95),
      l: Math.min(Math.max(litSums[b] / buckets[b], lLo), lHi),
    });
    if (picked.length === 5) break;
  }
  // Wider shifts made red art grow magenta/purple pools.
  const PAD_OFFSETS = [5, -5, 9, -9];
  let pad = 0;
  while (picked.length < 4 && pad < PAD_OFFSETS.length) {
    const base = picked[0] ?? { h: hue, s: 0.6, l: 0.5 };
    picked.push({
      h: normalizeHue(base.h + PAD_OFFSETS[pad++]),
      s: Math.max(base.s - 0.08, sFloor),
      l: Math.min(base.l + 0.05, lHi),
    });
  }
  return { hue, sat, luma, swatches: picked.map(hsl) };
}

function okChroma(r: number, g: number, b: number): number {
  const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const R = lin(r), G = lin(g), B = lin(b);
  const L = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const M = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const S = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return Math.hypot(1.9779984951 * L - 2.428592205 * M + 0.4505937099 * S, 0.0259040371 * L + 0.7827717662 * M - 0.808675766 * S);
}

function rgbToHsl(r: number, g: number, b: number): Hsl {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = 60 * (((g - b) / d) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  return { h: ((h % 360) + 360) % 360, s: Math.min(s, 1), l };
}

export function hsl(c: Hsl): string {
  return `hsl(${c.h.toFixed(1)} ${(c.s * 100).toFixed(0)}% ${(c.l * 100).toFixed(0)}%)`;
}
