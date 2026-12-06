import { readFile } from "node:fs/promises";

/** Real Musixmatch richsync word timings under stand-in words (see the file's note). */
export async function richsyncTracks() {
  const doc = JSON.parse(await readFile(new URL("./fixtures/richsync.json", import.meta.url), "utf8"));
  return doc.tracks;
}

export const asLyrics = (t) => ({ synced: true, word_synced: true, source: "musixmatch", partial: false, lines: t.lines });

export function installSweepReader(page) {
  return page.evaluate(() => {
    window.readSweep = () => {
      const lines = [...document.querySelectorAll(".lyrics-scroll .lyric-line")];
      const filled = lines.filter((l) => l.classList.contains("lyric-line--wordfill"));
      if (filled.length === 0) return null;
      const line = filled[0];
      const spans = [...line.querySelectorAll(".lyric-piece")];
      const pad = parseFloat(getComputedStyle(spans[0]).paddingLeft);
      const textBox = (node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getBoundingClientRect();
      };
      const pieces = spans.map((s) => {
        const r = s.getBoundingClientRect();
        const lit = s.querySelector(".lyric-window--lit");
        const ramp = parseFloat(getComputedStyle(lit).getPropertyValue("--sweep-ramp")) || 0;
        const dim = lit.getBoundingClientRect().right - r.left;
        const own = textBox(s.lastChild);
        const copyOff = Math.max(
          ...[...s.querySelectorAll(".lyric-copy")].map((c) => {
            const b = textBox(c.firstChild);
            return Math.max(Math.abs(b.left - own.left), Math.abs(b.top - own.top), Math.abs(b.width - own.width));
          }),
        );
        return {
          lit: dim - ramp,
          dim,
          dimFrom: s.querySelector(".lyric-window--dim").getBoundingClientRect().left - r.left,
          copyOff,
          width: r.width - 2 * pad,
          left: r.left,
          top: r.top,
          height: r.height,
          rects: s.getClientRects().length,
          text: s.lastChild.textContent,
        };
      });
      const xs = [];
      const range = document.createRange();
      let before = 0;
      spans.forEach((s, p) => {
        const node = s.lastChild; // its own text, after its windows
        const n = node?.textContent.length ?? 0;
        for (let i = 0; i < n; i++) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          xs.push(before + range.getBoundingClientRect().left - pieces[p].left - pad);
        }
        before += pieces[p].width;
      });
      xs.push(before);
      return { index: lines.indexOf(line), filled: filled.length, pad, pieces, xs };
    };
  });
}

export function paintedEdge(s) {
  let px = 0;
  let partial = 0;
  let phase = "lit";
  let ordered = true;
  let litEnd = 0;
  let dimStart = null;
  for (const p of s.pieces) {
    const full = p.width + 2 * s.pad;
    if (p.lit >= full - 0.01 && p.dim >= full - 0.01) {
      if (phase !== "lit") ordered = false;
      px += p.width;
      litEnd = px;
    } else if (p.lit <= 0.01 && p.dim <= 0.01) {
      if (dimStart == null) dimStart = px;
      phase = "dim";
    } else {
      if (phase !== "lit") ordered = false;
      partial++;
      phase = "dim";
      litEnd = px + p.lit - s.pad;
      dimStart = px + p.dim - s.pad;
      px += (p.lit + p.dim) / 2 - s.pad;
    }
  }
  return { px, partial, ordered, litEnd, dimStart: dimStart ?? px };
}

/** The spec, restated: word k owns the x span from its first character to
 *  the next word's, crossed linearly from its timestamp to the next word's
 *  (the last word: to the line's end, else 600 ms). */
export function expectedEdge(line, xs, t) {
  const words = line.words;
  const at = [];
  let c = 0;
  for (const w of words) {
    at.push(xs[Math.min(c, xs.length - 1)]);
    c += w.text.length;
  }
  at.push(xs[xs.length - 1]);
  let sung = 0;
  while (sung < words.length && words[sung].time_ms <= t) sung++;
  if (sung === 0) return { px: 0, unsungAt: at[0] };
  const start = words[sung - 1].time_ms;
  const end = line.end_ms;
  const next = words[sung]?.time_ms ?? (end != null && end > start ? end : start + 600);
  const within = Math.min(Math.max((t - start) / (next - start), 0), 1);
  return { px: at[sung - 1] + within * (at[sung] - at[sung - 1]), unsungAt: at[sung] };
}
