// Word-synced lyrics must look like line-synced ones: the same wrapped Rap
// God line, paused at the same instants, drawn by the compositor sweep and
// line by line, compared pixel for pixel over the lyrics region. Everything
// but the sweep's unsung part (dim, which line by line has no counterpart
// for) and its feather must match to compositing noise — the context lines,
// the sung part, the glow: the copies are plain text like every other line
// and sit at the line's exact subpixel position, so nothing reads as a
// weight change. (Until 2026-10-29 the copies and every line of a
// word-synced lyric were gradient-clipped text, which paints about a
// quarter less ink: word-synced lyrics read thinner than line-synced ones.)
// The instants include the feather narrowing at both ends of a visual
// line.
import { reboot, watchBoots } from "../connect.mjs";
import { asLyrics, expectedEdge, installSweepReader, paintedEdge, richsyncTracks } from "../sweep.mjs";

/** Compare two PNG screenshots (base64) in the page, with `skip` (rects in
 *  the images' CSS px) left out: the largest channel difference outside and
 *  inside the skipped rects, how many pixels differ by more than 8 outside,
 *  and a heatmap of the difference (base64 PNG). */
function diff(page, a, b, skip, dpr) {
  return page.evaluate(
    async ({ a, b, skip, dpr }) => {
      const load = (s) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = `data:image/png;base64,${s}`; });
      const [ia, ib] = await Promise.all([load(a), load(b)]);
      const c = document.createElement("canvas");
      c.width = ia.width;
      c.height = ia.height;
      const g = c.getContext("2d");
      const pixels = (img) => { g.clearRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0); return g.getImageData(0, 0, c.width, c.height).data; };
      const da = pixels(ia);
      const db = pixels(ib);
      const heat = g.createImageData(c.width, c.height);
      const skipped = (x, y) => skip.some((r) => x >= r.x * dpr && x < (r.x + r.w) * dpr && y >= r.y * dpr && y < (r.y + r.h) * dpr);
      let outside = 0, inside = 0, over8 = 0;
      for (let i = 0; i < da.length; i += 4) {
        const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
        const p = i / 4;
        if (skipped(p % c.width, Math.floor(p / c.width))) inside = Math.max(inside, d);
        else {
          outside = Math.max(outside, d);
          if (d > 8) over8++;
        }
        heat.data[i] = Math.min(255, d * 16);
        heat.data[i + 1] = da[i + 1] / 3;
        heat.data[i + 2] = da[i + 2] / 3;
        heat.data[i + 3] = 255;
      }
      g.putImageData(heat, 0, 0);
      return { outside, inside, over8, heat: c.toDataURL("image/png").split(",")[1] };
    },
    { a, b, skip, dpr },
  );
}

export default async function ({ page, assert, save, geometry }) {
  const tracks = await richsyncTracks();
  const rapGod = tracks.find((t) => t.track === "Rap God" && t.lines[0].time_ms === 9950);
  const line = rapGod.lines[1]; // 11.64–16.04 s, wraps
  const item = { ...(await page.evaluate(() => window.audit.playback.item)), id: "LookRapGod", uri: "spotify:track:LookRapGod", duration_ms: rapGod.duration_ms };
  const playback = { ...(await page.evaluate(() => window.audit.defaults.playback)), item, is_playing: false, progress_ms: line.time_ms };
  await watchBoots(page);

  const boot = async (wordSync) => {
    await page.evaluate((on) => {
      localStorage.setItem("strata.wordSweep", "compositor");
      localStorage.setItem("strata.wordSync", on ? "1" : "0");
    }, wordSync);
    await reboot(page, { lyrics: asLyrics(rapGod), playback });
    await page.locator(wordSync ? ".lyric-line--wordfill" : ".lyric-line--active").waitFor();
    await page.evaluate(() => document.fonts.ready);
    await installSweepReader(page);
    // What the lyric clock last published — what the sweep shows. (Its
    // `lyricsNow` reads the play position until the clock first publishes.)
    await page.evaluate(() => window.audit.lyricsClock((t) => (window.published = t)));
  };
  const snapshot = (ms) => page.evaluate((p) => window.audit.snapshot(p), { ...playback, progress_ms: ms });
  // Paused exactly at play position `ms`, the lyric clock at `ms + offset`
  // (its calibration). A jump of over 1.5 s snaps the clock — a paused
  // glide lands within 1 ms, at a point its step rate decides — so the
  // instant is reached from a far one. Then the fades and the line glide
  // finish, and the line is re-centred the way a resize does it (the
  // boot's glide aimed at the layout before the webfonts arrived).
  let offset = 0;
  // Poll `fn` in the page until it holds (page.waitForFunction takes a
  // returned promise for a truthy result and never polls again).
  const until = async (fn, arg) => {
    const end = Date.now() + 10_000;
    while (!(await page.evaluate(fn, arg))) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${fn}`);
      await page.waitForTimeout(50);
    }
  };
  const settle = async (ms) => {
    await snapshot(ms + 60_000);
    await until((far) => window.published > far, ms + 50_000);
    await snapshot(ms);
    await until(
      (want) =>
        new Promise((done) => {
          const box = document.querySelector(".lyrics-scroll");
          const act = document.querySelector(".lyric-line--active");
          if (window.published !== want || document.getAnimations().length > 0 || !act) return done(false);
          // Re-centre (a no-op once centred) and check it holds for a while.
          window.dispatchEvent(new Event("resize"));
          const at = box.scrollTop;
          setTimeout(() => done(box.scrollTop === at && Math.abs(at - (act.offsetTop - box.clientHeight / 2 + act.clientHeight / 2)) < 1), 300);
        }),
      ms + offset,
    );
  };
  const region = () =>
    page.evaluate(() => {
      const r = document.querySelector(".lyrics-region").getBoundingClientRect();
      return { x: Math.floor(r.left - 40), y: Math.floor(r.top), width: Math.ceil(r.width + 80), height: Math.ceil(r.height) };
    });

  // The compositor sweep first: it also finds the instants where the
  // feather narrows at the end of the first visual line and the start of
  // the second.
  await boot(true);
  await snapshot(playback.progress_ms + 60_000);
  await until((far) => window.published > far, playback.progress_ms + 50_000);
  offset = (await page.evaluate(() => window.published)) - playback.progress_ms - 60_000;
  await settle(playback.progress_ms);
  const s0 = await page.evaluate(() => window.readSweep());
  assert.ok(s0.pieces.length >= 2, `the line wraps (${s0.pieces.length} pieces)`);
  const w0 = s0.pieces[0].width;
  const at = (lo, hi) => {
    for (let t = line.time_ms; t < line.end_ms; t++) {
      const px = expectedEdge(line, s0.xs, t).px;
      if (px > lo && px < hi) return t;
    }
    throw new Error(`no instant puts the edge between ${lo} and ${hi}px`);
  };
  const instants = [
    line.time_ms + 4, // the first word's first px: the feather narrowed at the line's start
    at(w0 - 10, w0 - 4), // narrowed at the first visual line's end
    at(w0 + 4, w0 + 10), // and at the second's start
    13_500,
    14_600,
    15_700,
    line.end_ms + 400, // all lit
  ].map((t) => Math.round(t - offset));
  const box = await region();
  const shots = {};
  const skips = {};
  for (const ms of instants) {
    await settle(ms);
    const s = await page.evaluate(() => window.readSweep());
    const got = paintedEdge(s);
    const want = expectedEdge(line, s.xs, ms + offset);
    assert.ok(Math.abs(got.px - want.px) <= 1, `at ${ms}: edge at ${got.px}px, the timing puts it at ${want.px}px`);
    // What isn't sung yet — the feather on, and the rest of, each piece the
    // edge hasn't passed — in the region's coordinates.
    skips[ms] = s.pieces
      .filter((p) => p.lit < p.width + 2 * s.pad - 0.01)
      .map((p) => ({
        x: p.left + Math.max(p.lit, 0) - box.x - 2,
        y: p.top - box.y - 2,
        w: p.width + 2 * s.pad - Math.max(p.lit, 0) + 4,
        h: p.height + 4,
      }));
    shots[ms] = (await page.screenshot({ clip: box })).toString("base64");
  }

  // The same instants, line by line.
  await boot(false);
  const report = [];
  for (const ms of instants) {
    await settle(ms);
    const ref = (await page.screenshot({ clip: box })).toString("base64");
    const d = await diff(page, shots[ms], ref, skips[ms], geometry.dpr);
    report.push(`${ms + offset}: sung/context ${d.outside} (${d.over8} px > 8)`);
    await save(`${ms + offset}-word`, Buffer.from(shots[ms], "base64"));
    await save(`${ms + offset}-line`, Buffer.from(ref, "base64"));
    await save(`${ms + offset}-diff`, Buffer.from(d.heat, "base64"));
    assert.ok(d.outside <= 8, `${ms + offset}: word and line differ by ${d.outside} outside the unsung part (${d.over8} px over 8)`);
  }
  console.log(`     ${geometry.name}, max channel difference per instant (lyric clock ms): ${report.join(" | ")}`);
}
