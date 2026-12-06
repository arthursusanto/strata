// Album-art-derived accent system. Samples the current cover on a canvas,
// picks a vibrant swatch, and generates the accent ramp as CSS custom
// properties on :root plus the swatches the backdrop paints with. Lightness
// floors keep AA contrast over the dark glass surfaces. Falls back to the
// design's cyan family when the image can't be sampled (CORS, load failure,
// no art). The pixel analysis itself lives in paletteMath.ts.

import { create } from "zustand";
import {
  DEFAULT_HUE,
  hsl,
  normalizeHue,
  paletteFromPixels,
  type CoverPalette,
  type Hsl,
} from "./paletteMath";

type PaletteState = {
  /** Distinct vibrant swatches from the cover (css colors) — the backdrop's
   *  colors, in every mode. */
  swatches: string[];
  /** Mean perceptual luma of the cover, 0–1 — drives the ink ground level. */
  luma: number;
  coverUrl: string | null;
  /** True when the cover is taller than wide (canvas switches to the
   *  full-bleed portrait panel). Measured here so Canvas doesn't have to
   *  load the image a second time just to read its aspect ratio. */
  coverPortrait: boolean;
};

function defaultSwatches(h: number): string[] {
  return [h, (h + 40) % 360, (h - 30 + 360) % 360, (h + 80) % 360, (h + 180) % 360].map((hh, i) =>
    hsl({ h: hh, s: 0.62, l: i % 2 ? 0.5 : 0.56 }),
  );
}

export const usePalette = create<PaletteState>(() => ({
  swatches: defaultSwatches(DEFAULT_HUE),
  luma: 0.45,
  coverUrl: null,
  coverPortrait: false,
}));

type Extracted = CoverPalette & { portrait: boolean };
const cache = new Map<string, Extracted>();

const NO_ART: Extracted = {
  hue: DEFAULT_HUE,
  sat: 0.62,
  luma: 0.45,
  swatches: defaultSwatches(DEFAULT_HUE),
  portrait: false,
};

// Monotonic request id: a slow cover load must never overwrite the palette of
// a cover that was requested after it.
let paletteReq = 0;

export async function applyPaletteFromCover(url: string | null): Promise<void> {
  const req = ++paletteReq;
  if (!url) {
    setAccent(NO_ART, null);
    return;
  }
  if (cache.has(url)) {
    setAccent(cache.get(url)!, url);
    return;
  }
  try {
    const img = await loadImage(url);
    const extracted = extractPalette(img);
    extracted.portrait = img.naturalHeight / Math.max(img.naturalWidth, 1) > 1.15;
    cache.set(url, extracted);
    if (cache.size > 40) cache.delete(cache.keys().next().value!);
    if (req !== paletteReq) return; // superseded by a newer cover
    setAccent(extracted, url);
  } catch {
    if (req === paletteReq) setAccent(NO_ART, url);
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

/** Exported for the palette contact sheet's timing (tests/browser/palette-sheet.mjs). */
export function extractPalette(img: HTMLImageElement): Extracted {
  const N = 40;
  const canvas = document.createElement("canvas");
  canvas.width = N;
  canvas.height = N;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return { ...NO_ART };
  ctx.drawImage(img, 0, 0, N, N);
  return { ...paletteFromPixels(ctx.getImageData(0, 0, N, N).data, N * N), portrait: false };
}

// ---- Ramp generation ---------------------------------------------------

function setAccent(extracted: Extracted, coverUrl: string | null) {
  const h = normalizeHue(extracted.hue);
  const v = (name: string, value: string) =>
    document.documentElement.style.setProperty(name, value);

  // Chroma confidence: the ramp's saturation follows how colorful the cover
  // actually is. A grey cover with a faint blue cast (Olivia Dean's "so easy
  // to fall in love") used to get the full-vividness ramp — the whole app
  // turned blue. Now it turns SILVER: same lightness ladder, whisper of the
  // cast's hue. Colorful covers are unaffected (conf saturates at 1).
  const conf = Math.min(1, Math.max(0, (extracted.sat - 0.08) / 0.3));
  const k = 0.16 + 0.84 * conf;
  const S = (s: number) => s * k;

  // Core ramp — hue from the art, lightness pinned to the design's cyan
  // reference values so contrast over glass stays AA.
  v("--acc-fill", hsl({ h, s: S(0.95), l: 0.68 }));
  v("--acc-chip", hsl({ h, s: S(0.95), l: 0.82 }));
  v("--acc-lyric", hsl({ h, s: S(0.9), l: 0.93 }));
  v("--acc-eyebrow", hsla({ h, s: S(0.9), l: 0.78 }, 0.7));
  v("--acc-link", hsl({ h, s: S(0.85), l: 0.75 }));
  v("--acc-link-hover", hsl({ h, s: S(0.9), l: 0.86 }));
  v("--acc-glow", hsla({ h, s: S(0.95), l: 0.68 }, 0.3));
  v("--acc-glow-strong", hsla({ h, s: S(0.95), l: 0.72 }, 0.55));
  v("--acc-ring", hsla({ h, s: S(0.95), l: 0.68 }, 0.45));
  v("--acc-ring-soft", hsla({ h, s: S(0.95), l: 0.68 }, 0.12));
  v("--acc-btn-bg", hsla({ h, s: S(0.95), l: 0.68 }, 0.14));
  v("--acc-btn-bg-hover", hsla({ h, s: S(0.95), l: 0.68 }, 0.24));
  v("--acc-row-bg", hsla({ h, s: S(0.95), l: 0.68 }, 0.08));
  v("--acc-grad-hi", hsl({ h, s: S(0.95), l: 0.82 }));
  v("--acc-grad-lo", hsl({ h, s: S(0.75), l: 0.61 }));
  v("--acc-grad-shadow", hsla({ h, s: S(0.75), l: 0.61 }, 0.25));
  v("--acc-ink", hsl({ h, s: S(0.77), l: 0.1 }));
  v("--acc-caption", hsla({ h, s: S(0.9), l: 0.78 }, 0.5));

  usePalette.setState({
    swatches: extracted.swatches,
    luma: extracted.luma,
    coverUrl,
    coverPortrait: extracted.portrait,
  });
}

function hsla(c: Hsl, a: number): string {
  return `hsl(${c.h.toFixed(1)} ${(c.s * 100).toFixed(0)}% ${(c.l * 100).toFixed(0)}% / ${a})`;
}
