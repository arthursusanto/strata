// The word sweep's edge moves on every frame of the lyric clock while
// playing — the field's ~60Hz, every display frame up to that — and not
// once while paused. Each update writes the active line's window translates
// (a composited move), so the frames in which they changed are the sweep's
// updates; counted against the display's frames over the same second and a
// half, on Rap God's densest lines. (The default headless Chromium renders
// in software and manages ~20 frames/s on this page; `npm run smoke --
// --gpu` uses the GPU, as WebView2 does, and reaches ~60.) Paused, the clock
// settles and nothing in the lyrics is written at all.
import { asLyrics, richsyncTracks } from "../sweep.mjs";

export default async function ({ page, assert, wait, geometry }) {
  const tracks = await richsyncTracks();
  const rapGod = tracks.find((t) => t.track === "Rap God" && t.lines[0].time_ms === 37870);
  await page.evaluate((ly) => window.audit.set({ lyrics: ly }), asLyrics(rapGod));
  const item = await page.evaluate((ms) => ({ ...window.audit.playback.item, id: "RateRapGod", uri: "spotify:track:RateRapGod", duration_ms: ms }), rapGod.duration_ms);
  await page.evaluate((p) => window.audit.snapshot(p), { item, is_playing: true, progress_ms: 38_200 });
  await page.locator(".lyric-line--wordfill").waitFor();
  await wait(300);

  /** Over `ms`: display frames, frames in which the active line's windows
   *  moved, and style writes anywhere in the lyrics. */
  const count = (ms) =>
    page.evaluate(
      (ms) =>
        new Promise((done) => {
          const lyrics = document.querySelector(".lyrics-scroll");
          let frames = 0;
          let moved = 0;
          let writes = 0;
          let last = null;
          const windows = () => [...document.querySelectorAll(".lyric-line--wordfill .lyric-window")].map((w) => w.style.translate).join();
          const observer = new MutationObserver((records) => (writes += records.length));
          observer.observe(lyrics, { attributes: true, attributeFilter: ["style"], subtree: true });
          const t0 = performance.now();
          const frame = () => {
            const now = windows();
            frames++;
            if (last !== null && now !== last) moved++;
            last = now;
            if (performance.now() - t0 < ms) requestAnimationFrame(frame);
            else {
              observer.disconnect();
              done({ frames, moved, writes, secs: (performance.now() - t0) / 1000 });
            }
          };
          requestAnimationFrame(frame);
        }),
      ms,
    );

  const playing = await count(1500);
  console.log(`     ${geometry.name} playing: ${(playing.moved / playing.secs).toFixed(1)} sweep updates/s over ${(playing.frames / playing.secs).toFixed(1)} frames/s`);
  // Every frame, unless the display outruns the clock's 60Hz.
  const expected = Math.min(playing.frames - 1, 60 * playing.secs);
  assert.ok(playing.moved >= 0.9 * expected, `the sweep moved on ${playing.moved} of ${playing.frames} frames`);
  // The windows reach past the line; they must never widen what the lyrics
  // can scroll (they scrolled sideways, and the scroller repainted as the
  // windows moved).
  const sideways = await page.evaluate(() => {
    const box = document.querySelector(".lyrics-scroll");
    box.scrollLeft = 500;
    return { scrollWidth: box.scrollWidth, clientWidth: box.clientWidth, scrollLeft: box.scrollLeft };
  });
  assert.ok(sideways.scrollWidth <= sideways.clientWidth && sideways.scrollLeft === 0, `the lyrics scroll sideways: ${JSON.stringify(sideways)}`);

  // Paused: the clock glides back to the paused position and settles (its
  // last publish lands once it is within 1 ms, ~2 s here); then not one
  // write in the lyrics.
  await page.evaluate((p) => window.audit.snapshot(p), { item, is_playing: false, progress_ms: 39_000 });
  await page.evaluate(
    () =>
      new Promise((done, fail) => {
        let last = performance.now();
        const stop = window.audit.lyricsClock(() => (last = performance.now()));
        const t0 = performance.now();
        const check = setInterval(() => {
          if (performance.now() - last < 1000) {
            if (performance.now() - t0 > 8000) (clearInterval(check), stop(), fail(new Error("the paused clock never settled")));
            return;
          }
          clearInterval(check);
          stop();
          done();
        }, 50);
      }),
  );
  const paused = await count(1500);
  console.log(`     ${geometry.name} paused: ${paused.moved} sweep updates, ${paused.writes} style writes in ${paused.secs.toFixed(1)} s`);
  assert.equal(paused.moved, 0, "the sweep moved while paused");
  assert.equal(paused.writes, 0, "the lyrics were written to while paused");
}
