// A line change's fades (color, opacity, glow) and glide are stepped by hand
// on the shared 60Hz frame clock, not at the display's rate: CSS still
// creates the transitions, Strata pauses them as they start and moves them
// to each frame's time. Checked here: they are paused and advancing, they
// all finish on the classes' own values, a retarget mid-fade (a seek) leaves
// nothing behind, and the glide still lands centered. And on a word-synced
// lyric, the incoming word-fill line fades the same way while its sweep runs.
import { asLyrics, richsyncTracks } from "../sweep.mjs";

export default async function ({ page, assert, snapshot, wait }) {
  const transitions = () =>
    page.evaluate(() =>
      [...document.querySelectorAll(".lyric-line")]
        .flatMap((el) => el.getAnimations())
        .filter((a) => a instanceof CSSTransition)
        .map((a) => ({ state: a.playState, time: Number(a.currentTime), prop: a.transitionProperty })),
    );
  const active = () => page.evaluate(() => [...document.querySelectorAll(".lyric-line")].findIndex((el) => el.classList.contains("lyric-line--active")));
  const settled = () =>
    page.evaluate(() => {
      const box = document.querySelector(".lyrics-scroll");
      const lines = [...document.querySelectorAll(".lyric-line")];
      const el = lines.find((l) => l.classList.contains("lyric-line--active"));
      const target = el.offsetTop - box.clientHeight / 2 + el.clientHeight / 2;
      const want = { a1: 0.34, a2: 0.26, b1: 0.3, b2: 0.22, far: 0.16 };
      const wrong = lines.flatMap((l, i) => {
        const bucket = [...l.classList].find((c) => /^lyric-line--d/.test(c))?.slice(13);
        const got = Number(getComputedStyle(l).opacity);
        return bucket && Math.abs(got - want[bucket]) > 0.001 ? [`line ${i} ${bucket}: ${got}`] : [];
      });
      return { off: Math.abs(box.scrollTop - Math.min(target, box.scrollHeight - box.clientHeight)), wrong };
    });

  // Playing just before line 4 (40 s): the change happens under the clock.
  await snapshot({ is_playing: true, progress_ms: 39_600 });
  await page.waitForFunction(() => document.querySelectorAll(".lyric-line")[4]?.classList.contains("lyric-line--active"), null, { timeout: 5000 });
  const first = await transitions();
  assert.ok(first.length >= 4, `the line change fades several properties: ${JSON.stringify(first)}`);
  assert.ok(first.every((t) => t.state === "paused"), `stepped by hand, not by CSS: ${JSON.stringify(first)}`);
  await wait(120);
  const later = await transitions();
  assert.ok(later.length > 0 && later.every((t) => t.state === "paused"), JSON.stringify(later));
  assert.ok(Math.min(...later.map((t) => t.time)) > Math.min(...first.map((t) => t.time)) + 50, `the fades advance: ${JSON.stringify({ first, later })}`);
  // All done after the longest fade (700 ms) and the glide (900 ms).
  await page.waitForFunction(() => document.getAnimations().filter((a) => a instanceof CSSTransition).length === 0, null, { timeout: 3000 });
  await wait(300);
  let s = await settled();
  assert.deepEqual(s.wrong, [], "every line ends on its class's opacity");
  assert.ok(s.off < 1, `the glide landed ${s.off}px off centre`);
  assert.equal(await active(), 4);

  // A retarget mid-fade: two line changes 150 ms apart (a seek, then the
  // next line). The first change's fades are replaced, never left paused.
  await snapshot({ is_playing: true, progress_ms: 65_000 });
  await page.waitForFunction(() => document.querySelectorAll(".lyric-line")[6]?.classList.contains("lyric-line--active"), null, { timeout: 5000 });
  await wait(150);
  await snapshot({ is_playing: true, progress_ms: 80_500 });
  await page.waitForFunction(() => document.querySelectorAll(".lyric-line")[8]?.classList.contains("lyric-line--active"), null, { timeout: 5000 });
  assert.ok((await transitions()).every((t) => t.state === "paused"));
  await page.waitForFunction(() => document.getAnimations().filter((a) => a instanceof CSSTransition).length === 0, null, { timeout: 3000 });
  await wait(300);
  s = await settled();
  assert.deepEqual(s.wrong, [], "after a retarget, every line still ends on its class's opacity");
  assert.ok(s.off < 1, `after a retarget the glide landed ${s.off}px off centre`);

  // Word-synced: the incoming word-fill line's color and glow fades are
  // stepped the same way, its sweep keeps moving through them, and nothing
  // under its windows transitions (the copies' fills are their own, so the
  // fades never repaint them); the fades end on the active line's glow.
  const tracks = await richsyncTracks();
  const brightside = tracks.find((t) => t.track === "Mr. Brightside");
  await page.evaluate((ly) => window.audit.set({ lyrics: ly }), asLyrics(brightside));
  const item = await page.evaluate(() => ({ ...window.audit.playback.item, id: "PacedBrightside", uri: "spotify:track:PacedBrightside" }));
  const second = brightside.lines[1].time_ms;
  await snapshot({ item, is_playing: true, progress_ms: second - 400 });
  await page.waitForFunction((t) => document.querySelector(".lyric-line--wordfill")?.textContent.includes(t), brightside.lines[1].text.slice(0, 12), { timeout: 5000 });
  const fill = () =>
    page.evaluate(() => {
      const line = document.querySelector(".lyric-line--wordfill");
      return {
        line: line.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => ({ state: a.playState, prop: a.transitionProperty })),
        inside: [...line.querySelectorAll(".lyric-windows, .lyric-windows *")].flatMap((el) => el.getAnimations()).length,
        windows: [...line.querySelectorAll(".lyric-window")].map((w) => w.style.translate).join(),
      };
    });
  const early = await fill();
  assert.ok(early.line.length >= 2 && early.line.every((t) => t.state === "paused"), `the word-fill line's fades are stepped by hand: ${JSON.stringify(early.line)}`);
  assert.equal(early.inside, 0, "something under the sweep's windows transitions");
  await wait(150);
  const mid = await fill();
  assert.notEqual(mid.windows, early.windows, "the sweep stood still during the fades");
  await page.waitForFunction(() => document.getAnimations().filter((a) => a instanceof CSSTransition).length === 0, null, { timeout: 3000 });
  const glow = await page.evaluate(() => getComputedStyle(document.querySelector(".lyric-line--wordfill")).textShadow);
  assert.match(glow, /rgba?\(/, `the active line ends without its glow (${glow})`);
}
