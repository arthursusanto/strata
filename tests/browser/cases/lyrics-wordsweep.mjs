// Word-by-word sweep on REAL Musixmatch richsync (tests/browser/fixtures):
// with the lyric clock running, every tick's edge — where the windows over
// the dim and lit copies actually are — must sit where the word timings put
// it — never lighting a word not yet sung — advancing
// monotonically across the visual lines a long line wraps into, handing
// off cleanly at line changes and after seeks, surviving window resizes
// (which re-split the line) and a word/line toggle while paused. Plus a
// width sweep: the split must settle on one piece per visual line at every
// window size, never oscillate.
import { asLyrics, expectedEdge, installSweepReader, paintedEdge, richsyncTracks } from "../sweep.mjs";

export default async function ({ page, geometry, assert, wait, shot }) {
  const tracks = await richsyncTracks();
  const rapGod = tracks.find((t) => t.track === "Rap God" && t.lines[0].time_ms === 9950);
  const brightside = tracks.find((t) => t.track === "Mr. Brightside");
  await installSweepReader(page);

  const load = async (t, progress_ms, is_playing) => {
    await page.evaluate((ly) => window.audit.set({ lyrics: ly }), asLyrics(t));
    const item = await page.evaluate(
      ({ id, ms }) => ({ ...window.audit.playback.item, id, uri: `spotify:track:${id}`, duration_ms: ms }),
      { id: `Sweep${t.track.replace(/\W/g, "")}`, ms: t.duration_ms },
    );
    await page.evaluate((p) => window.audit.snapshot(p), { item, is_playing, progress_ms });
    await page.locator(".lyric-line--wordfill").waitFor();
    return item;
  };
  // `label` marks the log in the same turn as the seek, so no tick of the
  // old position lands after the mark.
  const seek = (item, progress_ms, is_playing = true, label = null) =>
    page.evaluate(
      ({ p, label }) => {
        if (label) window.sweepLog?.push({ mark: label });
        window.audit.snapshot(p);
      },
      { p: { item, is_playing, progress_ms }, label },
    );
  // Within 5 s past `ms`: right after a seek the clock still reads the old
  // position for a tick, which must not satisfy the wait.
  const clockAt = (ms) =>
    page.waitForFunction((ms) => window.audit.lyricsNow() >= ms && window.audit.lyricsNow() < ms + 5000, ms, { timeout: 15_000, polling: 50 });
  const mark = (what) => page.evaluate((what) => window.sweepLog?.push({ mark: what }), what);
  const startLog = () =>
    page.evaluate(() => {
      window.sweepLog = [];
      // A microtask: after every subscriber of this tick has painted.
      window.sweepStop = window.audit.lyricsClock((t) => queueMicrotask(() => window.sweepLog.push({ t, w: innerWidth, s: window.readSweep() })));
    });
  const stopLog = () => page.evaluate(() => (window.sweepStop(), window.sweepLog));
  // While resize frames are watched, each resize must really render before
  // the case moves on. Paced by the lyric clock alone, a resize issued late
  // (on a loaded machine the clock is already past its mark) was followed by
  // the next one within the same frame, so its width never painted at all.
  const resize = async (w, h) => {
    await mark(`resize ${w}x${h}`);
    const seen = await page.evaluate(() => window.frameLog?.length ?? -1);
    await page.setViewportSize({ width: w, height: h });
    if (seen >= 0) {
      await page.waitForFunction(({ seen, w }) => window.frameLog.slice(seen).some((f) => f.w === w), { seen, w });
    }
  };

  /** What is wrong with one recorded paint (empty = nothing). */
  const problems = (s, line, t, at) => {
    const out = [];
    if (s.filled !== 1) out.push(`${at}: ${s.filled} word-fill lines at once`);
    if (!s.pieces.every((p) => p.rects === 1)) out.push(`${at}: a piece spans two visual lines ${JSON.stringify(s.pieces.map((p) => p.rects))}`);
    if (!s.pieces.every((p, i) => i === 0 || p.top > s.pieces[i - 1].top + 1)) out.push(`${at}: pieces share a visual line`);
    if (s.pieces.map((p) => p.text).join("") !== line.text) out.push(`${at}: pieces lost text`);
    // The dim window starts where the lit one's feather starts, and the
    // copies never move with their windows.
    for (const [i, p] of s.pieces.entries()) {
      if (Math.abs(p.dimFrom - p.lit) > 0.01) out.push(`${at}: piece ${i}'s dim window starts at ${p.dimFrom.toFixed(2)}px, its feather at ${p.lit.toFixed(2)}px`);
      if (p.copyOff > 0.02) out.push(`${at}: piece ${i}'s copies sit ${p.copyOff.toFixed(3)}px off its text`);
    }
    const got = paintedEdge(s);
    const want = expectedEdge(line, s.xs, t);
    if (!got.ordered || got.partial > 1) out.push(`${at}: visual lines not lit…edge…dim in order ${JSON.stringify(s.pieces)}`);
    if (Math.abs(got.px - want.px) > 1) out.push(`${at}: edge at ${got.px.toFixed(1)}px, the timing puts it at ${want.px.toFixed(1)}px`);
    if (got.litEnd > want.unsungAt + 0.5) out.push(`${at}: lit to ${got.litEnd.toFixed(1)}px, past the unsung word at ${want.unsungAt.toFixed(1)}px`);
    if (got.dimStart < want.px - 0.5) out.push(`${at}: dim from ${got.dimStart.toFixed(1)}px, before the sung edge ${want.px.toFixed(1)}px`);
    return { out, got };
  };

  /** Check every recorded tick. A mark restarts the monotonic check (a
   *  resize: at its first tick at the new width). Ticks
   *  are read right after the sweep paints, which right after a resize can
   *  be BEFORE the line's resize observer re-measures — a paint the screen
   *  never shows (the observer runs first in the frame; `frames` checks
   *  those). So up to two of the first ticks at the new width may be off;
   *  never more. (Ticks still at the old width, before the resize lands,
   *  must all be right.) */
  const check = (log, lines, label) => {
    let last = null;
    let jumpOk = false; // a seek may land on any line (after a tick or so on the old one)
    let ticks = 0;
    let resizedTo = null; // the width a resize mark asked for, until its first tick there
    let settling = 0;
    let unsettled = 0;
    const seen = new Set();
    let maxPieces = 0;
    for (const e of log) {
      if (e.mark) {
        last = null;
        if (e.mark.startsWith("resize")) resizedTo = Number(e.mark.match(/(\d+)x/)[1]);
        else jumpOk = true;
        continue;
      }
      const s = e.s;
      if (!s) continue;
      if (e.w === resizedTo) {
        resizedTo = null;
        settling = 2;
        last = null; // the new width rescales the edge's px
      }
      const at = `${label} line ${s.index} t=${Math.round(e.t)}`;
      const { out, got } = problems(s, lines[s.index], e.t, at);
      if (out.length && settling > 0) {
        settling--;
        unsettled++;
        continue;
      }
      settling = 0;
      assert.deepEqual(out, []);
      if (last && last.index === s.index) {
        assert.ok(got.px >= last.px - 0.5, `${at}: the edge moved back ${last.px.toFixed(1)} -> ${got.px.toFixed(1)}px`);
      }
      if (last && last.index !== s.index) {
        if (!jumpOk) assert.equal(s.index, last.index + 1, `${at}: skipped from line ${last.index}`);
        jumpOk = false;
      }
      last = { index: s.index, px: got.px };
      seen.add(s.index);
      maxPieces = Math.max(maxPieces, s.pieces.length);
      ticks++;
    }
    return { ticks, lines: [...seen], maxPieces, unsettled };
  };

  /** Record what the resize frames actually paint: a resize observer on the
   *  active line made AFTER the app's runs after it within the same frame,
   *  so it reads the stops that frame shows. */
  const watchFrames = () =>
    page.evaluate(() => {
      window.frameLog = [];
      window.frameObserver = new ResizeObserver(() => window.frameLog.push({ w: innerWidth, t: window.audit.lyricsNow(), s: window.readSweep() }));
      window.frameObserver.observe(document.querySelector(".lyric-line--wordfill"));
    });
  const stopFrames = () => page.evaluate(() => (window.frameObserver.disconnect(), window.frameLog));

  // 1. Playing through Rap God's long lines at the default window size,
  //    resized wider, to the minimum and back mid-line: line 2 hands off to
  //    line 3 at the instant line 2 ends (11.64 s), and line 3 wraps three
  //    ways at the default size.
  const defaults = { width: geometry.width, height: geometry.height };
  await resize(1000, 720);
  const rg = await load(rapGod, 10_400, true);
  await startLog();
  await clockAt(12_300);
  await watchFrames(); // line 3 of the song stays active through the resizes
  await shot("default-size");
  // Wider at the same scale: the line re-splits (three pieces to two).
  await resize(1400, 720);
  await clockAt(12_900);
  await resize(720, 520);
  await clockAt(13_600);
  await shot("min-size");
  await resize(1000, 720);
  await clockAt(14_400);
  const frames = await stopFrames();
  await clockAt(16_300);
  // 2. Seeks: far ahead (the clock snaps), then a little back (it glides).
  await seek(rg, 21_600, true, "seek");
  await clockAt(23_000);
  // No mark: the clock glides back, so the edge must still never retreat.
  await seek(rg, 22_300);
  await wait(1200);
  let log = await stopLog();
  let r = check(log, rapGod.lines, "rap god");
  console.log(`     ${geometry.name}: ${r.ticks} ticks checked (${r.unsettled} unshown ones right after a resize), ${frames.length} resize frames, up to ${r.maxPieces} pieces`);
  // Every resize rendered (`resize` waits for it), and the frames must show
  // at least two different splits, every one of them painting the right
  // stops.
  for (const w of [1400, 720, 1000]) assert.ok(frames.some((f) => f.w === w), `no frame painted at ${w}px`);
  const splits = new Set(frames.map((f) => f.s.pieces.map((p) => p.text.length).join()));
  assert.ok(splits.size >= 2, `the resizes never re-split the line: ${[...splits]}`);
  for (const f of frames) assert.deepEqual(problems(f.s, rapGod.lines[f.s.index], f.t, `resize frame t=${Math.round(f.t)}`).out, []);
  assert.ok(r.ticks >= 60, `only ${r.ticks} ticks recorded`);
  assert.deepEqual(r.lines, [0, 1, 3], "lines 2, 3 and (after the seek) 5 of the song were active");
  assert.ok(r.maxPieces >= 3, `the long line never wrapped three ways (${r.maxPieces})`);

  // 3. A seek while paused lands on another line, which mounts AFTER the
  //    clock published (paused, it publishes nothing more): the sweep must
  //    start from the lyric clock — offset included — not the raw play
  //    position. Then a word/line toggle remounts it: same edge again.
  await seek(rg, 13_500, false);
  // Polled by hand: page.waitForFunction takes a returned promise for a
  // truthy result and never polls again.
  const steady = async () => {
    const end = Date.now() + 10_000;
    const same = () =>
      page.evaluate(
        () =>
          new Promise((done) => {
            const a = JSON.stringify(window.readSweep()?.pieces.map((p) => p.lit));
            setTimeout(() => done(a === JSON.stringify(window.readSweep()?.pieces.map((p) => p.lit))), 400);
          }),
      );
    while (!(await same())) assert.ok(Date.now() < end, "the paused sweep never came to rest");
  };
  await steady();
  const pausedAt = async () => {
    const { s, t } = await page.evaluate(() => ({ s: window.readSweep(), t: window.audit.lyricsNow() }));
    return { got: paintedEdge(s), want: expectedEdge(rapGod.lines[s.index], s.xs, t), t };
  };
  const first = await pausedAt();
  const before = first.got;
  assert.ok(before.px > 0 && before.partial === 1, `paused mid-line: ${JSON.stringify(before)}`);
  assert.ok(Math.abs(before.px - first.want.px) <= 1, `paused at ${first.t}: edge at ${before.px.toFixed(1)}px, the clock puts it at ${first.want.px.toFixed(1)}px`);
  await page.evaluate(() => window.audit.ui.getState().setWordSync(false));
  await page.locator(".lyric-line--wordfill").waitFor({ state: "detached" });
  await page.evaluate(() => window.audit.ui.getState().setWordSync(true));
  await page.locator(".lyric-line--wordfill").waitFor();
  const after = paintedEdge(await page.evaluate(() => window.readSweep()));
  assert.ok(Math.abs(after.px - before.px) < 0.5, `remounted edge moved ${before.px.toFixed(1)} -> ${after.px.toFixed(1)}px`);
  await shot("paused-toggled");

  // 4. Width sweep, paused on the longest line: one piece per visual line
  //    at every size, and the split stays put frame to frame (an
  //    oscillating split would also throw React's update-depth error).
  const frame = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(window.readSweep())))));
  for (let w = 720; w <= 1920; w += 41) {
    await page.setViewportSize({ width: w, height: 800 });
    await frame(); // let the resize land
    const a = await frame();
    const b = await frame();
    assert.ok(a.pieces.every((p) => p.rects === 1), `${w}px: a piece wraps ${JSON.stringify(a.pieces.map((p) => p.text))}`);
    assert.ok(a.pieces.every((p, i) => i === 0 || p.top > a.pieces[i - 1].top + 1), `${w}px: pieces share a visual line`);
    assert.deepEqual(b.pieces.map((p) => p.text), a.pieces.map((p) => p.text), `${w}px: the split changed between frames`);
  }

  // 5. The harness window: Mr. Brightside's opening line hands off to the
  //    next while playing.
  await page.setViewportSize(defaults);
  await load(brightside, 8_900, true);
  await startLog();
  await clockAt(10_600);
  log = await stopLog();
  r = check(log, brightside.lines, "brightside");
  assert.deepEqual(r.lines, [0, 1], "the opening line handed off to the next");
  await shot("harness-size");
}
