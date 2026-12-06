// Italic lyric glyphs are never clipped at the edges of the lyrics box, and
// the room for them doesn't move the text or change where lines wrap. Lines
// start and end on the largest overhangs in IBM Plex Serif Italic
// (ƒ, j, f, y, J).
import { settle } from "../layout.mjs";

export const everyGeometry = true;

const SHORT = ["ƒjord jumpy fly", "jumpy fjords yield self", "Jif"];
const LONG =
  "ƒjord jumpy fly jif self jumpy ƒjord jiff fly jumpy self ƒjord jumpy fly jif yelf jumpy ƒjord jiff";
const TEXTS = [SHORT[0], SHORT[1], LONG, LONG.split(" ").reverse().join(" "), SHORT[2], SHORT[0]];
const LINE_MS = 10_000;

function lyrics(mode) {
  const lines = TEXTS.map((text, i) => {
    const words = text.split(" ").map((w, j, all) => ({
      time_ms: i * LINE_MS + j * 400,
      text: j < all.length - 1 ? `${w} ` : w,
    }));
    return { time_ms: mode === "plain" ? null : i * LINE_MS, text, words: mode === "word" ? words : null };
  });
  return { synced: mode !== "plain", word_synced: mode === "word", source: "audit", lines };
}

export default async function ({ page, assert, snapshot, shot }) {
  for (const mode of ["word", "line", "plain"]) {
    await page.evaluate((ly) => window.audit.set({ lyrics: ly }), lyrics(mode));
    const item = await page.evaluate((id) => ({ ...window.audit.playback.item, id, uri: `spotify:track:${id}` }), `Clip${mode}`);
    // Paused (frozen clock) near the end of the long line: its first visual
    // line is lit, the sweep edge is on the next one.
    await snapshot({ item, is_playing: false, progress_ms: 2 * LINE_MS + 6_600 });
    const lineSel = mode === "plain" ? ".lyrics-plain" : ".lyric-line--active";
    await page.locator(lineSel).waitFor();
    if (mode !== "plain") await page.locator(".lyric-line--active", { hasText: LONG.slice(0, 20) }).waitFor();
    await settle(page, ".lyrics-region");
    // The re-centre glide is stepped by hand: wait until the line is centred.
    if (mode !== "plain") {
      await page.waitForFunction(() => {
        const box = document.querySelector(".lyrics-scroll");
        const act = document.querySelector(".lyric-line--active");
        return Math.abs(box.scrollTop - (act.offsetTop - box.clientHeight / 2 + act.clientHeight / 2)) < 1;
      });
    }

    const m = await page.evaluate(() => {
      const region = document.querySelector(".lyrics-region").getBoundingClientRect();
      const box = document.querySelector(".lyrics-scroll, .lyrics-plain");
      const b = box.getBoundingClientRect();
      const cs = getComputedStyle(box);
      const fs = parseFloat(getComputedStyle(document.querySelector(".lyric-line, .lyrics-plain")).fontSize);
      const lines = [];
      for (const el of box.querySelectorAll(".lyric-line, .lyrics-plain > div")) {
        const byTop = new Map();
        const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of range.getClientRects()) {
            if (r.width === 0) continue;
            const k = Math.round(r.top);
            const t = byTop.get(k);
            byTop.set(k, t ? [Math.min(t[0], r.left), Math.max(t[1], r.right), r.top, r.bottom] : [r.left, r.right, r.top, r.bottom]);
          }
        }
        const clips = [...el.querySelectorAll(".lyric-sweep, .lyric-piece")].flatMap((s) => [...s.getClientRects()]);
        lines.push({ text: [...byTop.values()], clips: clips.map((r) => [r.left, r.right, r.top, r.bottom]) });
      }
      return {
        region: { left: region.left, right: region.right, top: region.top, bottom: region.bottom, width: region.width },
        box: { left: b.left, right: b.right, contentLeft: b.left + parseFloat(cs.paddingLeft), contentRight: b.right - parseFloat(cs.paddingRight) },
        fs,
        lines,
      };
    });

    const pad = 40;
    const r = m.region;
    await shot(`${mode}-region`, { clip: { x: r.left - pad, y: r.top, width: r.width + 2 * pad, height: r.bottom - r.top } });
    await shot(`${mode}-left`, { clip: { x: r.left - pad, y: r.top, width: 120, height: r.bottom - r.top } });
    await shot(`${mode}-right`, { clip: { x: r.right - 160, y: r.top, width: 160 + pad, height: r.bottom - r.top } });

    const all = m.lines.flatMap((l) => l.text);
    const minLeft = Math.min(...all.map((t) => t[0]));
    assert.ok(Math.abs(minLeft - r.left) < 0.75, `${mode}: text starts at ${minLeft}, region at ${r.left}`);
    assert.ok(Math.abs(m.box.contentLeft - r.left) < 0.75, `${mode}: content box starts at ${m.box.contentLeft}`);
    const wrapped = m.lines.filter((l) => new Set(l.text.map((t) => Math.round(t[2]))).size > 1);
    assert.ok(wrapped.length >= 2, `${mode}: the long lines wrap (${wrapped.length})`);
    const room = 0.2 * m.fs;
    assert.ok(minLeft - m.box.left >= room, `${mode}: ${minLeft - m.box.left}px of room at the left edge`);
    const maxRight = Math.max(...all.map((t) => t[1]));
    assert.ok(m.box.right - maxRight >= room, `${mode}: ${m.box.right - maxRight}px of room at the right edge`);
    if (mode === "word") {
      for (const l of m.lines.filter((l) => l.clips.length > 0)) {
        for (const [left, right, top, bottom] of l.text) {
          const clip = l.clips.find((c) => c[2] <= top + 0.5 && c[3] >= bottom - 0.5 && c[0] <= left + 0.5 && c[1] >= right - 0.5);
          assert.ok(clip, `word: no clip box covers the visual line at y=${top}`);
          assert.ok(left - clip[0] >= room && clip[1] - right >= room, `word: clip box ${clip} too tight for text ${[left, right]}`);
        }
      }
    }
    await shot(mode);
  }
}
