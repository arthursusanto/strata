// Album colours through the real browser path (image → 40px canvas →
// extractor → swatches and accent tokens) for the edge cases in
// docs/PALETTE_EDGE_CASES_2026-10-26.md: tinted white paper stays silver
// instead of turning gold or yellow, a dominant field keeps the big second
// colours it has (the neon discs, a 40% orange) but not a small accent.
// The palette contact sheet (tests/browser/palette-sheet.mjs) covers the
// full corpus; this keeps the core cases in the smoke gate.
const svg = (body) =>
  "data:image/svg+xml," +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640">${body}</svg>`);
const COVERS = {
  cream: svg('<rect width="640" height="640" fill="rgb(246,241,230)"/><rect x="200" y="540" width="240" height="36" fill="rgb(110,108,104)"/>'),
  ivory: svg('<rect width="640" height="640" fill="rgb(255,252,233)"/><path d="M220 600 L280 140 L360 140 L420 600Z" fill="rgb(40,40,44)"/>'),
  neon: svg('<rect width="640" height="640" fill="#120a24"/><circle cx="200" cy="220" r="150" fill="#ff2fb3"/><circle cx="450" cy="430" r="150" fill="#22e0ff"/>'),
  twoTone: svg('<rect width="640" height="384" fill="#178f8a"/><rect y="384" width="640" height="256" fill="#e8742c"/>'),
  navyAccent: svg('<rect width="640" height="640" fill="rgb(18,30,74)"/><circle cx="470" cy="470" r="100" fill="rgb(240,130,40)"/>'),
};

export default async function ({ page, assert, shot }) {
  await page.evaluate(() => { window.audit.item = window.audit.tracks[0]; });
  const setCover = async (name) => {
    const url = await page.evaluate(([name, url]) => {
      const t = window.audit.tracks[0];
      const id = `PaletteCover${name}`;
      window.audit.item = { ...t, id, uri: `spotify:track:${id}`, album: { ...t.album, id, images: [{ url, width: 640, height: 640 }] } };
      window.audit.snapshot({ item: window.audit.item, is_playing: false });
      return url;
    }, [name, COVERS[name]]);
    await page.waitForFunction((url) => window.audit.palette.getState().coverUrl === url, url);
    return page.evaluate(() => {
      const parse = (css) => {
        const m = /hsl\(([\d.]+) (\d+)% (\d+)%/.exec(css);
        return { h: Number(m[1]), s: Number(m[2]) / 100, l: Number(m[3]) / 100 };
      };
      return {
        swatches: window.audit.palette.getState().swatches.map(parse),
        fill: parse(getComputedStyle(document.documentElement).getPropertyValue("--acc-fill")),
      };
    });
  };
  const near = (a, b, r = 24) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b)) <= r;
  const hasHue = (p, h) => p.swatches.some((s) => near(s.h, h));

  // Tinted white paper: silver swatches and a silver accent ramp.
  for (const name of ["cream", "ivory"]) {
    const p = await setCover(name);
    assert.ok(p.swatches.every((s) => s.h === 216 && s.s <= 0.1), `${name}: ${JSON.stringify(p.swatches)}`);
    assert.ok(p.fill.s <= 0.16, `${name}: accent should be silver, got ${JSON.stringify(p.fill)}`);
    await shot(name);
  }

  // A dominant field keeps big second colours...
  const neon = await setCover("neon");
  assert.ok(hasHue(neon, 322) && hasHue(neon, 189), `neon: ${JSON.stringify(neon.swatches)}`);
  await shot("neon");
  const twoTone = await setCover("twoTone");
  assert.ok(near(twoTone.swatches[0].h, 177, 10) && hasHue(twoTone, 23), `two-tone: ${JSON.stringify(twoTone.swatches)}`);

  // ...but not a small accent, and keeps its depth.
  const navy = await setCover("navyAccent");
  assert.ok(!hasHue(navy, 28), `navy: orange accent leaked ${JSON.stringify(navy.swatches)}`);
  assert.ok(near(navy.swatches[0].h, 226, 6) && navy.swatches[0].s >= 0.75 && navy.swatches[0].l <= 0.32, `navy lead ${JSON.stringify(navy.swatches[0])}`);
}
