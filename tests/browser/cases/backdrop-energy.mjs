// Ink follows the loopback meter: synthetic audio://energy packets (quiet,
// then loud, then quiet again) raise the ink's phase velocity quickly and
// let it fall back slowly, always by integrating the speed (the travelled
// phase never jumps), and a paused field stays still whatever arrives.
const QUIET = 0.02; // about -34 dBFS
const LOUD = 0.2; // about -14 dBFS
const LOUD_FROM = 2500;
const QUIET_FROM = 6000;
const END = 10000;

export default async function ({ page, assert, snapshot, wait }) {
  await page.locator(".ink-canvas").waitFor();
  await snapshot({ is_playing: true });
  await wait(300);

  // Packets at the backend's ~15Hz; samples on every display frame.
  const samples = await page.evaluate(
    async ({ QUIET, LOUD, LOUD_FROM, QUIET_FROM, END }) => {
      const { emit, inkMotion } = window.audit;
      const t0 = performance.now();
      let k = 0;
      const send = () => {
        const t = performance.now() - t0;
        const base = t >= LOUD_FROM && t < QUIET_FROM ? LOUD : QUIET;
        emit("audio://energy", { level: base * (1 + 0.04 * Math.sin(k++ * 1.7)) });
      };
      send();
      const timer = setInterval(send, 67);
      const out = [];
      await new Promise((done) => {
        const step = (now) => {
          out.push({ t: now - t0, travel: inkMotion.travel, speed: inkMotion.speed });
          if (now - t0 < END) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      });
      clearInterval(timer);
      return out;
    },
    { QUIET, LOUD, LOUD_FROM, QUIET_FROM, END },
  );

  // One entry per ink tick (the frame-sampled list repeats a tick's values).
  const ticks = samples.filter((s, i) => i === 0 || s.travel !== samples[i - 1].travel);
  assert.ok(ticks.length > 80, `the ink should tick throughout, got ${ticks.length}`);
  const speedAt = (from, to) => {
    const xs = ticks.filter((s) => s.t >= from && s.t < to).map((s) => s.speed);
    return xs.reduce((a, b) => a + b, 0) / xs.length;
  };
  const quiet = speedAt(LOUD_FROM - 800, LOUD_FROM);
  const loud = speedAt(QUIET_FROM - 800, QUIET_FROM);
  const after = speedAt(END - 800, END);
  assert.ok(loud > quiet + 0.5, `loud should move faster: quiet ${quiet.toFixed(2)}, loud ${loud.toFixed(2)}`);
  assert.ok(after < loud - 0.8, `quiet again should slow down: loud ${loud.toFixed(2)}, after ${after.toFixed(2)}`);

  // Fast attack, slow release: most of the rise within ~0.6 s of the swell,
  // while 0.4 s after the drop the speed has only begun to ease.
  const rise = speedAt(LOUD_FROM + 450, LOUD_FROM + 650);
  assert.ok(rise > quiet + 0.7 * (loud - quiet), `attack too slow: ${rise.toFixed(2)} of ${quiet.toFixed(2)}→${loud.toFixed(2)}`);
  const easing = speedAt(QUIET_FROM + 300, QUIET_FROM + 450);
  assert.ok(easing > after + 0.5 * (loud - after), `release too fast: ${easing.toFixed(2)} of ${loud.toFixed(2)}→${after.toFixed(2)}`);

  // Smooth: the phase only ever advances by speed × dt (no jumps), and the
  // speed changes by bounded steps between ticks.
  let worstStep = 0;
  for (let i = 1; i < ticks.length; i++) {
    const a = ticks[i - 1];
    const b = ticks[i];
    const dt = (b.t - a.t) / 1000;
    const moved = b.travel - a.travel;
    assert.ok(moved > 0 && moved <= b.speed * Math.min(dt + 0.05, 0.25) + 1e-9, `phase jumped by ${moved} in ${dt}s`);
    worstStep = Math.max(worstStep, Math.abs(b.speed - a.speed));
  }
  assert.ok(worstStep < 0.45, `speed stepped by ${worstStep.toFixed(3)} between two ticks`);

  // Paused: the field holds still even while packets keep arriving.
  await snapshot({ is_playing: false });
  await wait(600);
  const still = await page.evaluate(async (LOUD) => {
    const { emit, inkMotion } = window.audit;
    const canvas = document.querySelector(".ink-canvas");
    const before = { travel: inkMotion.travel, frame: canvas.toDataURL() };
    for (let i = 0; i < 12; i++) {
      emit("audio://energy", { level: LOUD * (i % 2 ? 1.6 : 0.6) });
      await new Promise((r) => setTimeout(r, 67));
    }
    return { moved: inkMotion.travel - before.travel, same: canvas.toDataURL() === before.frame };
  }, LOUD);
  assert.equal(still.moved, 0, "paused ink must not advance");
  assert.ok(still.same, "paused ink must stay pixel-stable");
}
