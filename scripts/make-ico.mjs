// Builds src-tauri/icons/icon.ico from the design's icon SVGs.
//
// Layout follows Windows shell conventions for maximum sharpness:
//  - a dense size ladder including the DPI-scaled shell sizes
//    (taskbar = 24px logical → 30/36/48px at 125/150/200% scaling),
//  - sizes ≤ 96 stored as classic uncompressed 32bpp BMP entries
//    (PNG-in-ICO is only reliably handled by the shell at 256px),
//  - 128/256 stored as PNG.
// Small sizes (≤24) use the legibility-tuned strata-icon-16.svg; the rest
// use the master strata-icon.svg.

import { readFileSync, writeFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";

const master = readFileSync("design_handoff_strata_gui/icon/strata-icon.svg", "utf8");
const small = readFileSync("design_handoff_strata_gui/icon/strata-icon-16.svg", "utf8");

const BMP_SIZES = [16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 96];
const PNG_SIZES = [128, 256];

function render(svg, size) {
  const r = new Resvg(svg, { fitTo: { mode: "width", value: size } });
  return r.render(); // { width, height, pixels (RGBA), asPng() }
}

/** 32bpp BGRA bottom-up DIB with empty AND mask — the classic ICO payload. */
function toDib(img) {
  const { width: w, height: h } = img;
  const rgba = img.pixels;
  const andStride = (((w + 31) >> 5) << 2); // 1bpp rows padded to 4 bytes
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(w, 4);
  header.writeInt32LE(h * 2, 8); // XOR + AND masks
  header.writeUInt16LE(1, 12); // planes
  header.writeUInt16LE(32, 14); // bpp
  header.writeUInt32LE(0, 16); // BI_RGB
  header.writeUInt32LE(w * h * 4 + andStride * h, 20);

  const xor = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    const srcRow = (h - 1 - y) * w * 4; // bottom-up
    for (let x = 0; x < w; x++) {
      const s = srcRow + x * 4;
      const d = (y * w + x) * 4;
      xor[d] = rgba[s + 2]; // B
      xor[d + 1] = rgba[s + 1]; // G
      xor[d + 2] = rgba[s]; // R
      xor[d + 3] = rgba[s + 3]; // A
    }
  }
  const and = Buffer.alloc(andStride * h); // all opaque (alpha channel rules)
  return Buffer.concat([header, xor, and]);
}

const entries = [];
// IMPORTANT: 256px goes FIRST. Tauri's codegen uses entries[0] as the app's
// runtime window icon (tauri-codegen image.rs), and the shell scales that
// for the taskbar — a small first entry means a blurry upscaled taskbar icon.
for (const size of [...PNG_SIZES].reverse()) {
  entries.push({ size, data: render(master, size).asPng() });
}
for (const size of [...BMP_SIZES].reverse()) {
  const img = render(size <= 24 ? small : master, size);
  entries.push({ size, data: toDib(img) });
}

const count = entries.length;
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // ICO
header.writeUInt16LE(count, 4);

const dir = [];
let offset = 6 + 16 * count;
for (const { size, data } of entries) {
  const e = Buffer.alloc(16);
  e.writeUInt8(size >= 256 ? 0 : size, 0);
  e.writeUInt8(size >= 256 ? 0 : size, 1);
  e.writeUInt8(0, 2);
  e.writeUInt8(0, 3);
  e.writeUInt16LE(1, 4); // planes
  e.writeUInt16LE(32, 6); // bpp
  e.writeUInt32LE(data.length, 8);
  e.writeUInt32LE(offset, 12);
  dir.push(e);
  offset += data.length;
}

const out = Buffer.concat([header, ...dir, ...entries.map((e) => e.data)]);
writeFileSync("src-tauri/icons/icon.ico", out);
console.log(
  `icon.ico written: ${count} entries (${[...BMP_SIZES, ...PNG_SIZES].join(", ")}), ${(out.length / 1024).toFixed(0)} kB`,
);
