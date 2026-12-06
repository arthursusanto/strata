// Ink backdrop: draws a still frame under reduced motion, animates on its own
// ~60Hz rAF clock only while playing, and freezes again on pause.
export default async function ({ page, assert, shot, snapshot, wait }) {
  // Ink is the default backdrop: a fresh profile boots straight into it.
  assert.equal(await page.evaluate(() => window.audit.ui.getState().backdropMode), "ink");
  await page.locator(".ink-canvas").waitFor();

  // Count ink redraws: every frame starts with clearRect on the ink canvas.
  await page.evaluate(() => {
    const proto = CanvasRenderingContext2D.prototype;
    const orig = proto.clearRect;
    window.audit.inkDraws = 0;
    proto.clearRect = function (...a) {
      if (this.canvas.classList.contains("ink-canvas")) window.audit.inkDraws++;
      return orig.apply(this, a);
    };
  });
  const draws = () => page.evaluate(() => window.audit.inkDraws);
  const frame = () => page.evaluate(() => document.querySelector(".ink-canvas").toDataURL());
  const painted = () =>
    page.evaluate(() => {
      const el = document.querySelector(".ink-canvas");
      const px = el.getContext("2d").getImageData(0, 0, el.width, el.height).data;
      let lit = 0;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 0) lit++;
      return lit / (px.length / 4);
    });

  // A paused field still redraws once when the palette lands or the layout
  // settles; wait for that before asserting stillness.
  const settle = async () => {
    for (let i = 0; i < 10; i++) {
      const n = await draws();
      await wait(500);
      if ((await draws()) === n) return;
    }
    throw new Error("ink kept redrawing while paused");
  };

  // Paused (fixture default): one still composition, no loop.
  assert.ok((await painted()) > 0.5, "paused canvas should carry the ink field");
  await settle();
  const before = await draws();
  const still1 = await frame();
  await wait(400);
  assert.equal(await draws(), before, "paused ink must not redraw");
  assert.equal(await frame(), still1, "paused ink must be pixel-stable");
  await shot("paused");

  // Playing: continuous motion, never above the 60Hz cap. Headless Chromium
  // composites the wash blur in software and manages only ~20 frames/s here;
  // the native 55Hz cadence is measured by scripts/perf/ink-frames.mjs and
  // the cap arithmetic by tests/inkPool.test.ts.
  await snapshot({ is_playing: true });
  await wait(300);
  const start = await draws();
  const moving1 = await frame();
  await wait(1000);
  const perSecond = (await draws()) - start;
  assert.ok(perSecond >= 10 && perSecond <= 62, `expected a capped ink loop, got ${perSecond} frames/s`);
  assert.notEqual(await frame(), moving1, "playing ink must move");
  await shot("playing");

  // Pause again: the loop stops and the field freezes without drifting.
  await snapshot({ is_playing: false });
  await settle();
  const frozen = await draws();
  const frozenFrame = await frame();
  await wait(400);
  assert.equal(await draws(), frozen, "ink must stop redrawing on pause");
  assert.equal(await frame(), frozenFrame, "paused ink must stay put");
}
