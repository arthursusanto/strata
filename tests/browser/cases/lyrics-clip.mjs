// Italic lyric glyphs must never be clipped at the edges of the lyrics box:
// not at the scroller's left edge, not at the wrap points of a long line
// (the word-fill sweep's copies show through windows clipped to each visual
// line's own box), and the fix
// must not move the text or change where lines wrap. Word-synced,
// line-synced and plain lyrics, with lines that start and end on the
// largest overhangs in IBM Plex Serif Italic (ƒ, j, f, y, J).
import { rects, settle } from "../layout.mjs";
import { installSweepReader } from "../sweep.mjs";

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
    await page.waitForTimeout(1000); // the hand-driven 900ms re-centre glide

    const m = await page.evaluate(() => {
      const region = document.querySelector(".lyrics-region").getBoundingClientRect();
      const box = document.querySelector(".lyrics-scroll, .lyrics-plain");
      const b = box.getBoundingClientRect();
      const cs = getComputedStyle(box);
      const fs = parseFloat(getComputedStyle(document.querySelector(".lyric-line, .lyrics-plain")).fontSize);
      // Every visual line of text: its advance box (the text nodes' Range
      // rects, merged per line) and, for sweep spans, the clip boxes (the
      // spans' fragments) it is painted into.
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

    // Evidence: the lyrics region, then its left and right edges.
    const pad = 40;
    const r = m.region;
    await shot(`${mode}-region`, { clip: { x: r.left - pad, y: r.top, width: r.width + 2 * pad, height: r.bottom - r.top } });
    await shot(`${mode}-left`, { clip: { x: r.left - pad, y: r.top, width: 120, height: r.bottom - r.top } });
    await shot(`${mode}-right`, { clip: { x: r.right - 160, y: r.top, width: 160 + pad, height: r.bottom - r.top } });

    // The text has not moved: it starts at the region's left edge.
    const all = m.lines.flatMap((l) => l.text);
    const minLeft = Math.min(...all.map((t) => t[0]));
    assert.ok(Math.abs(minLeft - r.left) < 0.75, `${mode}: text starts at ${minLeft}, region at ${r.left}`);
    // Wrapping width unchanged: the content box is the region less the
    // scrollbar gutter on the right.
    assert.ok(Math.abs(m.box.contentLeft - r.left) < 0.75, `${mode}: content box starts at ${m.box.contentLeft}`);
    const wrapped = m.lines.filter((l) => new Set(l.text.map((t) => Math.round(t[2]))).size > 1);
    assert.ok(wrapped.length >= 2, `${mode}: the long lines wrap (${wrapped.length})`);
    // The scroller (which clips horizontally) leaves room for the overhangs
    // and the glow on both sides.
    const room = 0.2 * m.fs;
    assert.ok(minLeft - m.box.left >= room, `${mode}: ${minLeft - m.box.left}px of room at the left edge`);
    const maxRight = Math.max(...all.map((t) => t[1]));
    assert.ok(m.box.right - maxRight >= room, `${mode}: ${m.box.right - maxRight}px of room at the right edge`);
    if (mode === "word") {
      // Every visual line of the sweeping line has its own clip box with
      // room on both sides (no fragment loses its padding at a wrap). The
      // other lines are plain text, which nothing clips but the scroller.
      for (const l of m.lines.filter((l) => l.clips.length > 0)) {
        for (const [left, right, top, bottom] of l.text) {
          const clip = l.clips.find((c) => c[2] <= top + 0.5 && c[3] >= bottom - 0.5 && c[0] <= left + 0.5 && c[1] >= right - 0.5);
          assert.ok(clip, `word: no clip box covers the visual line at y=${top}`);
          assert.ok(left - clip[0] >= room && clip[1] - right >= room, `word: clip box ${clip} too tight for text ${[left, right]}`);
        }
      }
      // The active long line is split per visual line: one clip box each.
      const active = await page.evaluate(() => [...document.querySelectorAll(".lyric-line--active .lyric-piece")].map((s) => s.getClientRects().length));
      assert.ok(active.length >= 2 && active.every((n) => n === 1), `active line pieces: ${active}`);
      // Its dim and lit copies show only through their windows, which keep
      // to the piece's clip box top to bottom and between them cover it end
      // to end, overhang room included: the lit window from its start, the
      // dim one to its end, meeting at the edge.
      const boxes = await page.evaluate(() =>
        [...document.querySelectorAll(".lyric-line--active .lyric-piece")].map((s) => {
          const r = (el) => { const b = el.getBoundingClientRect(); return [b.left, b.right, b.top, b.bottom]; };
          return { clip: r(s), lit: r(s.querySelector(".lyric-window--lit")), dim: r(s.querySelector(".lyric-window--dim")) };
        }),
      );
      for (const b of boxes) {
        const at = JSON.stringify(b);
        assert.ok([b.lit, b.dim].every((w) => Math.abs(w[2] - b.clip[2]) < 0.01 && Math.abs(w[3] - b.clip[3]) < 0.01), `word: a window leaves the clip box's height ${at}`);
        assert.ok(b.lit[0] <= b.clip[0] + 0.01 && b.dim[1] >= b.clip[1] - 0.01 && b.lit[1] >= b.dim[0] - 0.01, `word: the windows leave part of the clip box uncovered ${at}`);
      }
      // …and the one sweep edge runs across them in order: the first visual
      // line is fully sung (lit to its clip box's end), the edge sits inside
      // the second, the rest wait (dim from their clip box's start).
      await installSweepReader(page);
      const s = await page.evaluate(() => window.readSweep());
      const full = (p) => p.width + 2 * s.pad;
      const fills = JSON.stringify(s.pieces.map((p) => ({ lit: p.lit, dim: p.dim, full: full(p) })));
      assert.ok(s.pieces[0].lit >= full(s.pieces[0]) - 0.01, `first visual line not fully sung: ${fills}`);
      assert.ok(s.pieces[1].lit > 0 && s.pieces[1].dim < full(s.pieces[1]), `edge not inside the second visual line: ${fills}`);
      assert.ok(s.pieces.slice(2).every((p) => p.dim <= 0.01), `later visual lines lit: ${fills}`);
    }
    await shot(mode);
  }
}
