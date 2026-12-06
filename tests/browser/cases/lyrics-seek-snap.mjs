// A user seek moves the lyric clock at once, even a short one (bug squash
// 2026-10-29): the glide that smooths poll corrections slowed through a seek
// under 1.5 s, so clicking the line being sung kept its sweep going.
export default async function ({ page, assert, wait }) {
  await page.evaluate(() => {
    window.__lyricSub = window.audit.lyricsClock(() => {});
    window.audit.snapshot({ is_playing: true, progress_ms: 60000 });
  });
  await wait(1200);
  for (const delta of [-1200, 900]) {
    const r = await page.evaluate(async (delta) => {
      const a = window.audit;
      const to = a.lyricsNow() + delta;
      a.player.getState().seek(to);
      const at = performance.now();
      await new Promise((res) => setTimeout(res, 150));
      // Where the clock should be: the seek target, played on since.
      return { off: a.lyricsNow() - (to + (performance.now() - at)) };
    }, delta);
    // The clock leads the play position by ~67 ms; a glide would still be
    // most of the seek away.
    assert.ok(Math.abs(r.off) < 200, `seek ${delta} ms: the clock is ${Math.round(r.off)} ms off`);
    await wait(600);
  }
}
