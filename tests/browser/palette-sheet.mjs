// Palette contact sheet: runs the REAL cover extraction (src/ui/palette.ts)
// and the REAL backdrop renderer (src/components/Backdrop.tsx, under the
// window glass) on a corpus of covers, and writes contact sheets plus a
// results.json with an objective check of every swatch and render.
//
//   node tests/browser/palette-sheet.mjs --out <dir> [--covers <dir>]
//        [--only <substr>] [--compare <beforeDir>] [--time <large.jpg>]
//
// --out      where everything is written (keep it OUT of the repo).
// --covers   a folder of extra .jpg/.png covers (real art stays out of git);
//            synthetic edge-case covers are always generated.
// --compare  a previous --out: also writes compare-*.png, before/after rows
//            for every cover whose palette changed plus a sample of the rest.
// --time     times the extraction on one (large) cover.
//
// Each row: cover | swatches + accent tokens | ink | mesh | aurora. The
// objective check (OKLab/OKLCH) flags swatches whose hue barely occurs on
// the cover (OFF-HUE), whose chroma was invented (NEON), that sit far from
// every cover region (FAR), a lead swatch from a minor part of the cover
// (LEAD-MINOR), and renders whose coloured pixels sit far from every swatch
// (MIX: a third colour made by blending).
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const out = flag("--out");
if (!out) {
  console.error("usage: node tests/browser/palette-sheet.mjs --out <dir> [--covers <dir>] [--only <substr>] [--compare <dir>] [--time <file>]");
  process.exit(2);
}
const outDir = resolve(out);
const coversDir = flag("--covers");
const only = flag("--only");
const compareDir = flag("--compare");
const timeFile = flag("--time");
await mkdir(join(outDir, "img"), { recursive: true });
await mkdir(join(outDir, "covers"), { recursive: true });

const fixture = (await readFile(resolve(here, "fixture.tsx"), "utf8")).replaceAll('"../../src/', '"/src/');
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 1441, strictPort: false, open: false },
  plugins: [{
    name: "offline-smoke-fixture",
    enforce: "pre",
    transform(code, id) {
      if (id.replaceAll("\\", "/").endsWith("/src/main.tsx")) return fixture;
    },
  }],
});

// ---- Synthetic edge-case covers (drawn in the page, JPEG-encoded) ----------
// One entry per edge case. `type` png keeps alpha; everything else goes
// through the browser's JPEG encoder so chroma subsampling/noise are real.
async function makeSynthetic() {
  let seed = 7;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rect = (x, c, a, b, w, h) => { x.fillStyle = c; x.fillRect(a, b, w, h); };
  const disc = (x, c, cx, cy, r) => { x.fillStyle = c; x.beginPath(); x.arc(cx, cy, r, 0, Math.PI * 2); x.fill(); };
  const noise = (x, w, h, amount, chroma) => {
    const d = x.getImageData(0, 0, w, h);
    for (let i = 0; i < d.data.length; i += 4) {
      const n = (rnd() - 0.5) * 2 * amount;
      for (let k = 0; k < 3; k++) d.data[i + k] += chroma ? (rnd() - 0.5) * 2 * amount : n;
    }
    x.putImageData(d, 0, 0);
  };
  const text = (x, c, s, px, cx, cy) => {
    x.fillStyle = c;
    x.font = `700 ${px}px sans-serif`;
    x.textAlign = "center";
    x.textBaseline = "middle";
    x.fillText(s, cx, cy);
  };
  const grad = (x, stops, x0, y0, x1, y1) => {
    const g = x.createLinearGradient(x0, y0, x1, y1);
    stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c));
    return g;
  };
  const CASES = {
    "syn-red-green": (x) => { rect(x, "#c92a2a", 0, 0, 320, 640); rect(x, "#2b8a3e", 320, 0, 320, 640); },
    "syn-blue-yellow": (x) => { rect(x, "#1c4fd8", 0, 0, 320, 640); rect(x, "#f2c230", 320, 0, 320, 640); },
    "syn-red-cyan": (x) => { rect(x, "#d63031", 0, 0, 640, 320); rect(x, "#22c3d6", 0, 320, 640, 320); },
    "syn-two-tone-60-40": (x) => { rect(x, "#178f8a", 0, 0, 640, 384); rect(x, "#e8742c", 0, 384, 640, 256); },
    "syn-near-black": (x) => { rect(x, "rgb(13,12,16)", 0, 0, 640, 640); rect(x, "rgb(30,27,34)", 160, 200, 320, 240); noise(x, 640, 640, 3, false); },
    "syn-near-black-warm": (x) => { rect(x, "rgb(26,19,13)", 0, 0, 640, 640); disc(x, "rgb(44,33,24)", 320, 320, 180); noise(x, 640, 640, 3, false); },
    "syn-near-white-cream": (x) => { rect(x, "rgb(246,241,230)", 0, 0, 640, 640); text(x, "rgb(110,108,104)", "QUIET ROOM", 44, 320, 560); },
    "syn-near-white-cool": (x) => { rect(x, "rgb(238,242,247)", 0, 0, 640, 640); rect(x, "rgb(218,224,233)", 120, 120, 400, 400); text(x, "rgb(90,94,100)", "still", 60, 320, 320); },
    "syn-greyscale": (x) => { x.fillStyle = grad(x, ["#1c1c1c", "#9a9a9a", "#e6e6e6"], 0, 0, 640, 640); x.fillRect(0, 0, 640, 640); disc(x, "#3a3a3a", 380, 300, 150); disc(x, "#d0d0d0", 200, 450, 70); },
    "syn-bw-noise": (x) => { x.fillStyle = grad(x, ["#202020", "#8c8c8c", "#dcdcdc"], 0, 640, 640, 0); x.fillRect(0, 0, 640, 640); disc(x, "#505050", 320, 280, 170); noise(x, 640, 640, 7, true); },
    "syn-sepia": (x) => { x.fillStyle = grad(x, ["rgb(40,26,14)", "rgb(140,104,70)", "rgb(238,222,196)"], 0, 640, 0, 0); x.fillRect(0, 0, 640, 640); disc(x, "rgb(70,48,30)", 300, 380, 160); disc(x, "rgb(210,186,150)", 470, 160, 60); noise(x, 640, 640, 4, false); },
    "syn-brown-cream": (x) => { rect(x, "rgb(70,42,22)", 0, 0, 640, 330); rect(x, "rgb(236,224,200)", 0, 330, 640, 310); },
    "syn-skin-portrait": (x) => { rect(x, "rgb(128,128,130)", 0, 0, 640, 640); x.fillStyle = "rgb(224,172,138)"; x.beginPath(); x.ellipse(320, 360, 170, 220, 0, 0, Math.PI * 2); x.fill(); x.fillStyle = "rgb(160,106,74)"; x.beginPath(); x.ellipse(380, 400, 80, 150, 0, 0, Math.PI * 2); x.fill(); rect(x, "rgb(40,30,25)", 150, 110, 340, 110); },
    "syn-skin-on-white": (x) => { rect(x, "rgb(244,242,240)", 0, 0, 640, 640); x.fillStyle = "rgb(232,190,160)"; x.beginPath(); x.ellipse(320, 340, 230, 280, 0, 0, Math.PI * 2); x.fill(); x.fillStyle = "rgb(196,140,110)"; x.beginPath(); x.ellipse(250, 380, 60, 120, 0, 0, Math.PI * 2); x.fill(); },
    "syn-dark-navy": (x) => { rect(x, "rgb(18,30,74)", 0, 0, 640, 640); disc(x, "rgb(240,130,40)", 470, 470, 100); },
    "syn-very-dark-mixed": (x) => { rect(x, "rgb(12,18,40)", 0, 0, 640, 320); rect(x, "rgb(40,10,12)", 0, 320, 640, 320); noise(x, 640, 640, 3, false); },
    "syn-rainbow-gradient": (x) => { x.fillStyle = grad(x, ["hsl(0 80% 50%)", "hsl(60 80% 50%)", "hsl(120 80% 50%)", "hsl(180 80% 50%)", "hsl(240 80% 50%)", "hsl(300 80% 50%)", "hsl(360 80% 50%)"], 0, 0, 640, 0); x.fillRect(0, 0, 640, 640); },
    "syn-sunset-gradient": (x) => { x.fillStyle = grad(x, ["#f59f3a", "#e8566c", "#6b3fa0"], 0, 640, 0, 0); x.fillRect(0, 0, 640, 640); },
    "syn-text-black-red": (x) => { rect(x, "rgb(8,8,8)", 0, 0, 640, 640); text(x, "#e0262b", "NOISE", 64, 320, 560); },
    "syn-text-white-blue": (x) => { rect(x, "rgb(250,250,250)", 0, 0, 640, 640); text(x, "#1f4fd1", "blue hour", 48, 320, 90); },
    "syn-text-lime": (x) => { rect(x, "rgb(138,206,0)", 0, 0, 640, 640); text(x, "#000", "brat", 120, 320, 320); },
    "syn-big-sky": (x) => { x.fillStyle = grad(x, ["rgb(96,160,226)", "rgb(196,218,240)"], 0, 0, 0, 420); x.fillRect(0, 0, 640, 420); rect(x, "rgb(74,98,44)", 0, 420, 640, 220); rect(x, "rgb(200,40,40)", 300, 380, 24, 60); },
    "syn-big-wall": (x) => { rect(x, "rgb(214,200,178)", 0, 0, 640, 560); rect(x, "rgb(70,60,52)", 0, 560, 640, 80); rect(x, "rgb(200,30,40)", 270, 300, 90, 170); noise(x, 640, 640, 3, false); },
    "syn-grey-small-vivid": (x) => { rect(x, "rgb(120,120,120)", 0, 0, 640, 640); disc(x, "rgb(240,110,20)", 320, 330, 115); },
    "syn-grey-tiny-vivid": (x) => { rect(x, "rgb(120,120,120)", 0, 0, 640, 640); disc(x, "rgb(30,90,240)", 320, 330, 40); },
    "syn-transparent-png": (x) => { disc(x, "rgb(240,140,30)", 320, 320, 150); },
    "syn-wide": (x, w) => { rect(x, "rgb(22,38,92)", 0, 0, w / 2, 640); rect(x, "rgb(222,170,40)", w / 2, 0, w / 2, 640); },
    "syn-tall": (x, w, h) => { rect(x, "rgb(196,32,40)", 0, 0, w, h * 0.45); rect(x, "rgb(22,30,70)", 0, h * 0.45, w, h * 0.55); },
    "syn-constructivist": (x) => { rect(x, "rgb(240,236,226)", 0, 0, 640, 640); x.fillStyle = "#111"; x.beginPath(); x.moveTo(0, 640); x.lineTo(640, 0); x.lineTo(640, 160); x.lineTo(160, 640); x.fill(); x.fillStyle = "#cf1f25"; x.beginPath(); x.moveTo(0, 0); x.lineTo(260, 0); x.lineTo(0, 260); x.fill(); },
    "syn-fine-stripes": (x) => { for (let i = 0; i < 640; i += 2) { rect(x, "#e02020", i, 0, 1, 640); rect(x, "#2040e0", i + 1, 0, 1, 640); } },
    "syn-jpeg-lowq": (x) => { rect(x, "rgb(124,124,124)", 0, 0, 640, 640); rect(x, "rgb(210,30,30)", 60, 280, 520, 30); text(x, "#fff", "LOW", 90, 320, 180); },
    "syn-pastel": (x) => { rect(x, "#ece6f2", 0, 0, 640, 640); disc(x, "#c8a8e0", 240, 260, 170); disc(x, "#f5c9b8", 430, 420, 140); },
    "syn-olive-maroon": (x) => { rect(x, "rgb(85,90,30)", 0, 0, 320, 640); rect(x, "rgb(90,20,30)", 320, 0, 320, 640); },
    "syn-flat-purple": (x) => { rect(x, "rgb(110,50,160)", 0, 0, 640, 640); },
    "syn-red-boundary": (x) => { rect(x, "rgb(220,30,80)", 0, 0, 640, 320); rect(x, "rgb(220,60,30)", 0, 320, 640, 320); },
    "syn-neon": (x) => { rect(x, "#120a24", 0, 0, 640, 640); disc(x, "#ff2fb3", 200, 220, 150); disc(x, "#22e0ff", 450, 430, 150); },
    "syn-multi-quad": (x) => { rect(x, "#d9304a", 0, 0, 320, 320); rect(x, "#2b8fd9", 320, 0, 320, 320); rect(x, "#3fae5a", 0, 320, 320, 320); rect(x, "#f0c040", 320, 320, 320, 320); },
  };
  const SIZE = { "syn-wide": [1280, 640], "syn-tall": [640, 1100] };
  const QUALITY = { "syn-jpeg-lowq": 0.25 };
  const result = [];
  for (const [name, draw] of Object.entries(CASES)) {
    const [w, h] = SIZE[name] ?? [640, 640];
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true });
    draw(x, w, h);
    const png = name.endsWith("-png") || name === "syn-fine-stripes";
    const url = png ? c.toDataURL("image/png") : c.toDataURL("image/jpeg", QUALITY[name] ?? 0.85);
    result.push({ name, ext: png ? "png" : "jpg", w, h, b64: url.slice(url.indexOf(",") + 1) });
  }
  return result;
}

// ---- Objective check, run in a blank page ---------------------------------
async function analyze({ cover, swatches, renders }) {
  const lin = (c) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const oklab = (r, g, b) => {
    r = lin(r); g = lin(g); b = lin(b);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  };
  const lch = ([L, a, b]) => [L, Math.hypot(a, b), ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360];
  const hd = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });
  const pixels = (img, w, h) => {
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const x = c.getContext("2d", { willReadFrequently: true });
    x.imageSmoothingQuality = "high";
    x.drawImage(img, 0, 0, w, h);
    return x.getImageData(0, 0, w, h).data;
  };
  // Cover: every opaque pixel of a high-quality 128px reduction.
  const img = await load(cover);
  const CW = 128, CH = Math.max(1, Math.round((128 * img.naturalHeight) / img.naturalWidth));
  const cd = pixels(img, CW, CH);
  const pts = [];
  for (let i = 0; i < cd.length; i += 4) if (cd[i + 3] >= 128) pts.push(oklab(cd[i], cd[i + 1], cd[i + 2]));
  const n = pts.length;
  const CHROMA = 0.03;
  const hueBins = new Array(36).fill(0);
  let neutral = 0;
  const pl = pts.map(lch);
  for (const [, C, h] of pl) { if (C < CHROMA) neutral++; else hueBins[Math.floor(h / 10) % 36]++; }
  // k-means (k = 8, farthest-point seeding, deterministic) for region centroids.
  const K = Math.min(8, n);
  const cent = [pts[0]];
  while (cent.length < K) {
    let best = 0, bi = 0;
    for (let i = 0; i < n; i += 3) {
      let d = Infinity;
      for (const c of cent) d = Math.min(d, (pts[i][0] - c[0]) ** 2 + (pts[i][1] - c[1]) ** 2 + (pts[i][2] - c[2]) ** 2);
      if (d > best) { best = d; bi = i; }
    }
    cent.push(pts[bi]);
  }
  const assign = new Int32Array(n);
  for (let it = 0; it < 12; it++) {
    const sum = cent.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < n; i++) {
      let d = Infinity, bi = 0;
      cent.forEach((c, k) => { const e = (pts[i][0] - c[0]) ** 2 + (pts[i][1] - c[1]) ** 2 + (pts[i][2] - c[2]) ** 2; if (e < d) { d = e; bi = k; } });
      assign[i] = bi;
      const s = sum[bi]; s[0] += pts[i][0]; s[1] += pts[i][1]; s[2] += pts[i][2]; s[3]++;
    }
    sum.forEach((s, k) => { if (s[3]) cent[k] = [s[0] / s[3], s[1] / s[3], s[2] / s[3]]; });
  }
  const area = cent.map((_, k) => 0);
  for (let i = 0; i < n; i++) area[assign[i]]++;
  const regions = cent.map((c, k) => ({ lab: c, area: area[k] / n })).filter((r) => r.area >= 0.01);

  // Swatches.
  const probe = document.createElement("canvas").getContext("2d");
  const rgbOf = (css) => { probe.fillStyle = "#000"; probe.fillStyle = css; const v = parseInt(String(probe.fillStyle).slice(1), 16); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
  const sw = swatches.map((css, i) => {
    const lab = oklab(...rgbOf(css));
    const [L, C, h] = lch(lab);
    let share = 0, cc = [];
    for (const [, Cp, hp] of pl) if (Cp >= CHROMA && hd(hp, h) <= 20) { share++; cc.push(Cp); }
    share /= n;
    cc.sort((a, b) => a - b);
    const coverC = cc.length ? cc[Math.floor(cc.length * 0.9)] : 0;
    let dE = Infinity;
    for (const r of regions) dE = Math.min(dE, Math.hypot(0.35 * (lab[0] - r.lab[0]), lab[1] - r.lab[1], lab[2] - r.lab[2]));
    const flags = [];
    if (C >= 0.04 && share < 0.005) flags.push("OFF-HUE");
    if (C >= 0.04 && C - coverC > 0.05 && C > coverC * 2.5) flags.push("NEON");
    if (dE > 0.1) flags.push("FAR");
    return { i, css, L: +L.toFixed(3), C: +C.toFixed(3), h: +h.toFixed(0), share: +share.toFixed(4), coverC: +coverC.toFixed(3), dE: +(dE * 100).toFixed(1), flags };
  });
  const chromaticSw = sw.filter((s) => s.C >= 0.03);
  const coverHues = hueBins.map((c, b) => ({ h: b * 10 + 5, share: c / n })).filter((x) => x.share >= 0.01);

  // Renders: coloured pixels whose hue is far from every swatch / the cover.
  const rendered = {};
  for (const [mode, src] of Object.entries(renders)) {
    const ri = await load(src);
    const d = pixels(ri, 192, 108);
    let chroma = 0, third = 0, off = 0;
    for (let i = 0; i < d.length; i += 4) {
      const [, C, h] = lch(oklab(d[i], d[i + 1], d[i + 2]));
      if (C < 0.04) continue;
      chroma++;
      if (!chromaticSw.some((s) => hd(s.h, h) <= 35)) third++;
      if (!coverHues.some((c) => hd(c.h, h) <= 35)) off++;
    }
    rendered[mode] = { chromatic: +(chroma / (192 * 108)).toFixed(3), third: chroma ? +(third / chroma).toFixed(3) : 0, offCover: chroma ? +(off / chroma).toFixed(3) : 0 };
  }
  const flags = [];
  sw.forEach((s) => s.flags.forEach((f) => flags.push(`${f} s${s.i}`)));
  if (sw[0] && sw[0].C >= 0.04 && sw[0].share < 0.05) flags.push(`LEAD-MINOR ${(sw[0].share * 100).toFixed(1)}%`);
  for (const [mode, r] of Object.entries(rendered)) {
    if (r.third > 0.12) flags.push(`MIX ${mode} ${(r.third * 100).toFixed(0)}%`);
    if (r.offCover > 0.12) flags.push(`OFFCOVER ${mode} ${(r.offCover * 100).toFixed(0)}%`);
  }
  return { neutralShare: +(neutral / n).toFixed(3), coverHues, swatches: sw, rendered, flags };
}

// ---- Sheet HTML ------------------------------------------------------------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const dataUrl = async (path) => {
  const ext = extname(path).slice(1).toLowerCase();
  const mime = ext === "png" ? "image/png" : "image/jpeg";
  return `data:${mime};base64,${(await readFile(path)).toString("base64")}`;
};
async function paletteCells(dir, r) {
  const chips = r.swatches.map((s, i) => {
    const c = r.check?.swatches?.[i];
    const bad = c?.flags?.length ? ` <b>${c.flags.join(" ")}</b>` : "";
    return `<div class="chip"><i style="background:${s}"></i><span>${esc(s.replace(/^hsl\(|\)$/g, ""))}${c ? ` · ${(c.share * 100).toFixed(1)}% ΔE${c.dE}` : ""}${bad}</span></div>`;
  }).join("");
  const acc = Object.entries(r.accents).map(([k, v]) => `<i title="${k}" style="background:${v}"></i>`).join("");
  const renders = [];
  for (const mode of ["ink", "mesh", "aurora"]) {
    const m = r.check?.rendered?.[mode];
    renders.push(`<div class="render"><img src="${await dataUrl(join(dir, "img", `${r.name}-${mode}.jpg`))}"><span>${mode}${m ? ` · third ${(m.third * 100).toFixed(0)}% · off ${(m.offCover * 100).toFixed(0)}%` : ""}</span></div>`);
  }
  return `<div class="pal">${chips}<div class="acc">${acc}<span>luma ${r.luma.toFixed(2)}</span></div></div>${renders.join("")}`;
}
const CSS = `body{margin:0;background:#1b1d22;color:#ddd;font:12px/1.3 system-ui,sans-serif}
.row{display:flex;gap:10px;align-items:flex-start;padding:8px 10px;border-bottom:1px solid #333}
.row.after{border-bottom:2px solid #555;background:#202228}
.cov{width:150px}.cov img{width:150px;height:150px;object-fit:contain;background:repeating-conic-gradient(#888 0 25%,#666 0 50%) 0 0/16px 16px}
.cov span{display:block;width:150px;word-break:break-all;font-size:11px}.flags{color:#ffb070;font-weight:600}
.pal{width:230px}.chip{display:flex;gap:6px;align-items:center;margin-bottom:3px}.chip i{flex:none;width:26px;height:22px;border-radius:4px}
.chip span{font-size:10.5px}.chip b{color:#ff8a65}.acc{display:flex;gap:4px;align-items:center;margin-top:6px}
.acc i{width:18px;height:18px;border-radius:50%}.acc span{margin-left:6px;font-size:11px}
.render{width:267px}.render img{width:267px;height:150px;display:block}.render span{font-size:11px}
.tag{width:46px;font-weight:700;color:#9ad}`;

async function writeSheets(prefix, rows, perSheet, page) {
  const files = [];
  for (let s = 0; s * perSheet < rows.length; s++) {
    const html = `<!doctype html><meta charset="utf-8"><style>${CSS}</style>${rows.slice(s * perSheet, (s + 1) * perSheet).join("")}`;
    await page.setContent(html, { waitUntil: "load" });
    const file = join(outDir, `${prefix}-${String(s + 1).padStart(2, "0")}.png`);
    await page.screenshot({ path: file, fullPage: true });
    files.push(file);
  }
  return files;
}

// ---- Run ---------------------------------------------------------------------
const browser = await chromium.launch();
const results = [];
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, reducedMotion: "reduce" });
  const covers = new Map(); // url path -> { bytes, mime }
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1") return route.continue();
    const hit = url.hostname === "i.scdn.co" && covers.get(url.pathname);
    if (hit) return route.fulfill({ status: 200, body: hit.bytes, headers: { "content-type": hit.mime, "access-control-allow-origin": "*" } });
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(origin);
  await page.locator(".np-line--artist").waitFor();
  await page.evaluate(() => document.fonts.ready);
  // Only the backdrop and the glass: every other child of the frame goes.
  // The ink water's 1.2s background transition is skipped (same end state).
  await page.addStyleTag({ content: ".app-frame > :not(.app-wash):not(.app-glass) { opacity: 0 !important; } .ink-water { transition: none !important; }" });

  // Corpus.
  const corpus = [];
  for (const s of await page.evaluate(makeSynthetic)) {
    const bytes = Buffer.from(s.b64, "base64");
    await writeFile(join(outDir, "covers", `${s.name}.${s.ext}`), bytes);
    corpus.push({ name: s.name, kind: "synthetic", w: s.w, h: s.h, file: join(outDir, "covers", `${s.name}.${s.ext}`), bytes, mime: s.ext === "png" ? "image/png" : "image/jpeg" });
  }
  if (coversDir) {
    let index = [];
    try { index = JSON.parse(await readFile(join(coversDir, "index.json"), "utf8")); } catch {}
    for (const f of (await readdir(coversDir)).filter((f) => /\.(jpe?g|png)$/i.test(f)).sort()) {
      const name = basename(f, extname(f));
      const bytes = await readFile(join(coversDir, f));
      corpus.push({ name, kind: index.find((e) => e.name === name)?.kind ?? "real", w: 640, h: 640, file: join(coversDir, f), bytes, mime: /png$/i.test(f) ? "image/png" : "image/jpeg" });
    }
  }
  const selected = corpus.filter((c) => !only || c.name.includes(only));

  // Backdrop draw counter (as backdrop-modes.mjs): ink clears, fields put.
  await page.evaluate(() => {
    window.audit.bgDraws = 0;
    const proto = CanvasRenderingContext2D.prototype;
    for (const name of ["clearRect", "putImageData"]) {
      const orig = proto[name];
      proto[name] = function (...a) {
        if (this.canvas.closest?.(".app-wash")) window.audit.bgDraws++;
        return orig.apply(this, a);
      };
    }
  });
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      const n = await page.evaluate(() => window.audit.bgDraws);
      await page.waitForTimeout(150);
      if ((await page.evaluate(() => window.audit.bgDraws)) === n && i > 0) return;
    }
    throw new Error("backdrop kept redrawing");
  };
  const setMode = async (mode) => {
    await page.evaluate((m) => window.audit.ui.getState().setBackdropMode(m), mode);
    await page.locator(mode === "ink" ? ".ink-canvas" : `.field-canvas--${mode}`).waitFor();
    await settle();
  };

  const analysisPage = await context.newPage();
  for (const c of selected) {
    const path = `/image/${c.name}`;
    covers.set(path, { bytes: c.bytes, mime: c.mime });
    const url = `https://i.scdn.co${path}`;
    await setMode("ink");
    await page.evaluate(([name, url, w, h]) => {
      const t = window.audit.tracks[0];
      const id = `Sheet${name}`;
      window.audit.item = { ...t, id, uri: `spotify:track:${id}`, album: { ...t.album, id, images: [{ url, width: w, height: h }] } };
      window.audit.snapshot({ item: window.audit.item, is_playing: false });
    }, [c.name, url, Math.max(c.w, 640), c.h]);
    await page.waitForFunction((url) => window.audit.palette.getState().coverUrl === url, url);
    await settle();
    const state = await page.evaluate(() => {
      const p = window.audit.palette.getState();
      const css = getComputedStyle(document.documentElement);
      const acc = Object.fromEntries(["--acc-fill", "--acc-chip", "--acc-link", "--acc-grad-lo", "--acc-ink"].map((k) => [k, css.getPropertyValue(k).trim()]));
      return { swatches: p.swatches, luma: p.luma, portrait: p.coverPortrait, accents: acc };
    });
    const renders = {};
    for (const mode of ["ink", "mesh", "aurora"]) {
      if (mode !== "ink") await setMode(mode);
      const file = join(outDir, "img", `${c.name}-${mode}.jpg`);
      await page.screenshot({ path: file, type: "jpeg", quality: 90 });
      renders[mode] = await dataUrl(file);
    }
    const check = await analysisPage.evaluate(analyze, { cover: await dataUrl(c.file), swatches: state.swatches, renders });
    const r = { name: c.name, kind: c.kind, file: c.file, ...state, check };
    results.push(r);
    console.log(`${c.name.padEnd(40)} ${state.swatches.join(" ")}  ${check.flags.join(", ")}`);
  }
  if (errors.length) console.log(`page errors: ${errors.join(" | ")}`);
  await writeFile(join(outDir, "results.json"), JSON.stringify(results, null, 2));

  // Timing on one cover: the extraction itself (when palette.ts exports it)
  // and the whole applyPaletteFromCover path (load + decode + extract).
  if (timeFile) {
    covers.set("/image/timing", { bytes: await readFile(timeFile), mime: "image/jpeg" });
    const t = await page.evaluate(async () => {
      const m = await import("/src/ui/palette.ts");
      const url = "https://i.scdn.co/image/timing";
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.src = url;
      await img.decode();
      const out = { size: `${img.naturalWidth}x${img.naturalHeight}` };
      if (m.extractPalette) {
        const runs = [];
        for (let i = 0; i < 25; i++) {
          const s = performance.now();
          m.extractPalette(img);
          runs.push(performance.now() - s);
        }
        out.firstMs = +runs[0].toFixed(2);
        runs.sort((a, b) => a - b);
        out.medianMs = +runs[12].toFixed(2);
      }
      const e2e = [];
      for (let i = 0; i < 5; i++) {
        const s = performance.now();
        await m.applyPaletteFromCover(`${url}?run=${i}`);
        e2e.push(performance.now() - s);
      }
      e2e.sort((a, b) => a - b);
      out.applyMedianMs = +e2e[2].toFixed(2);
      return out;
    });
    console.log("timing:", JSON.stringify(t));
    await writeFile(join(outDir, "timing.json"), JSON.stringify(t, null, 2));
  }

  // Sheets.
  const sheetPage = await browser.newPage({ viewport: { width: 1320, height: 800 } });
  const rows = [];
  for (const r of results) {
    rows.push(`<div class="row"><div class="cov"><img src="${await dataUrl(r.file)}"><span>${esc(r.name)} (${esc(r.kind)})</span><span class="flags">${esc(r.check.flags.join(" · "))}</span></div>${await paletteCells(outDir, r)}</div>`);
  }
  const sheets = await writeSheets("sheet", rows, 10, sheetPage);
  console.log(`sheets: ${sheets.join(", ")}`);

  if (compareDir) {
    const before = JSON.parse(await readFile(join(resolve(compareDir), "results.json"), "utf8"));
    const same = (a, b) => JSON.stringify(a.swatches) === JSON.stringify(b.swatches) && JSON.stringify(a.accents) === JSON.stringify(b.accents) && a.luma === b.luma;
    const changed = [], unchanged = [];
    for (const r of results) {
      const b = before.find((x) => x.name === r.name);
      if (!b) continue;
      (same(b, r) ? unchanged : changed).push([b, r]);
    }
    console.log(`changed (${changed.length}): ${changed.map(([, r]) => r.name).join(", ")}`);
    console.log(`unchanged: ${unchanged.length}`);
    const sample = unchanged.filter((_, i) => i % Math.max(1, Math.floor(unchanged.length / 8)) === 0).slice(0, 8);
    const crows = [];
    for (const [b, r] of [...changed, ...sample]) {
      const tag = same(b, r) ? "same" : "changed";
      crows.push(`<div class="row"><div class="tag">before</div><div class="cov"><img src="${await dataUrl(r.file)}"><span>${esc(r.name)} — ${tag}</span><span class="flags">${esc(b.check.flags.join(" · "))}</span></div>${await paletteCells(resolve(compareDir), b)}</div>`);
      crows.push(`<div class="row after"><div class="tag">after</div><div class="cov"><span class="flags">${esc(r.check.flags.join(" · "))}</span></div>${await paletteCells(outDir, r)}</div>`);
    }
    const cs = await writeSheets("compare", crows, 10, sheetPage);
    await writeFile(join(outDir, "compare.json"), JSON.stringify({ changed: changed.map(([, r]) => r.name), sampleUnchanged: sample.map(([, r]) => r.name) }, null, 2));
    console.log(`compare sheets: ${cs.join(", ")}`);
  }
  await context.close();
} finally {
  await browser.close();
  await server.close();
}
