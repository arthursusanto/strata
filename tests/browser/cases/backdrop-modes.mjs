// The three backdrops (ink, mesh "Living gradient", aurora): the playing
// album's palette, still while paused, and for mesh and aurora a cross-fade
// on a track change.
const svg = (body) =>
  "data:image/svg+xml," +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640">${body}</svg>`);
const COVERS = {
  multi: svg('<rect width="320" height="320" fill="#d9304a"/><rect x="320" width="320" height="320" fill="#2b8fd9"/><rect y="320" width="320" height="320" fill="#3fae5a"/><rect x="320" y="320" width="320" height="320" fill="#f0c040"/>'),
  yellow: svg('<rect width="640" height="640" fill="#f2c53d"/><circle cx="330" cy="360" r="150" fill="#3a2a10"/><rect x="60" y="60" width="180" height="40" fill="#fff6e0"/>'),
  pastel: svg('<rect width="640" height="640" fill="#ece6f2"/><circle cx="240" cy="260" r="170" fill="#c8a8e0"/><circle cx="430" cy="420" r="140" fill="#f5c9b8"/>'),
  neon: svg('<rect width="640" height="640" fill="#120a24"/><circle cx="200" cy="220" r="150" fill="#ff2fb3"/><circle cx="450" cy="430" r="150" fill="#22e0ff"/>'),
};
const MODES = ["ink", "mesh", "aurora"];
const canvasOf = (mode) => (mode === "ink" ? ".ink-canvas" : `.field-canvas--${mode}`);

export default async function ({ page, assert, shot }) {
  await page.evaluate(() => {
    const read = (sel) => document.querySelector(sel).toDataURL();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const kept = {};
    window.bg = {
      kept,
      async still(sel, name) {
        let last = read(sel);
        let since = performance.now();
        let frames = 0;
        const end = since + 15000;
        while (performance.now() < end) {
          await new Promise((r) => requestAnimationFrame(r));
          const now = read(sel);
          if (now !== last) {
            last = now;
            since = performance.now();
            frames = 0;
          } else if (++frames >= 6 && performance.now() - since >= 400) {
            return ((kept[name] = now), true);
          }
        }
        return false;
      },
      async moves(sel) {
        const first = read(sel);
        for (let i = 0; i < 80; i++) {
          await sleep(100);
          if (read(sel) !== first) return true;
        }
        return false;
      },
      watch(sel) {
        const seen = new Set();
        let on = true;
        const frame = () => {
          if (!on) return;
          seen.add(read(sel));
          requestAnimationFrame(frame);
        };
        frame();
        window.bg.stop = () => ((on = false), seen.size);
      },
    };
  });
  const still = (mode, name = "last") => page.evaluate(([sel, name]) => window.bg.still(sel, name), [canvasOf(mode), name]);
  const setMode = async (mode) => {
    await page.evaluate((m) => window.audit.ui.getState().setBackdropMode(m), mode);
    await page.locator(canvasOf(mode)).waitFor();
  };
  const setPlaying = (on) =>
    page.evaluate((on) => window.audit.snapshot({ item: window.audit.item, is_playing: on }), on);
  // A different track: the player keeps the old object for the same id.
  const setCover = async (name) => {
    const url = COVERS[name];
    await page.evaluate(([name, url]) => {
      const t = window.audit.tracks[0];
      const id = `AuditCover${name}`;
      window.audit.item = { ...t, id, uri: `spotify:track:${id}`, album: { ...t.album, id, images: [{ url, width: 640, height: 640 }] } };
      window.audit.snapshot({ item: window.audit.item, is_playing: false });
    }, [name, url]);
    await page.waitForFunction((url) => window.audit.palette.getState().coverUrl === url, url);
  };
  const hues = (mode) =>
    page.evaluate((sel) => {
      const swatches = window.audit.palette.getState().swatches.map((s) => Number(/hsl\(([\d.]+)/.exec(s)[1]));
      const el = document.querySelector(sel);
      const px = el.getContext("2d").getImageData(0, 0, el.width, el.height).data;
      const found = [];
      for (let i = 0; i < px.length; i += 4) {
        const [r, g, b] = [px[i] / 255, px[i + 1] / 255, px[i + 2] / 255];
        const max = Math.max(r, g, b);
        const d = max - Math.min(r, g, b);
        if (d < 0.06) continue; // too grey to carry a hue
        const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        found.push((h * 60 + 360) % 360);
      }
      const dist = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
      return {
        swatches,
        coloured: found.length / (px.length / 4),
        near: found.filter((h) => swatches.some((s) => dist(h, s) <= 20)).length / found.length,
        missing: swatches.filter((s) => found.filter((h) => dist(h, s) <= 15).length < found.length * 0.01),
      };
    }, canvasOf(mode));
  const lyricBox = await page.locator(".lyrics-scroll").boundingBox();
  await page.addStyleTag({ content: ".lyrics-scroll { visibility: hidden !important; }" });

  let cover = "multi";
  await setCover(cover);
  for (const mode of MODES) {
    await setMode(mode);
    if (cover !== "multi") await setCover((cover = "multi"));
    assert.ok(await still(mode, "before"), `paused ${mode} kept redrawing`);

    if (mode === "ink") {
      const lit = await page.evaluate(() => {
        const el = document.querySelector(".ink-canvas");
        const px = el.getContext("2d").getImageData(0, 0, el.width, el.height).data;
        let lit = 0;
        for (let i = 3; i < px.length; i += 4) if (px[i] > 0) lit++;
        return lit / (px.length / 4);
      });
      assert.ok(lit > 0.5, `the ink field covers ${(lit * 100).toFixed(0)}% of its canvas`);
    } else {
      const h = await hues(mode);
      assert.ok(h.swatches.length >= 4, `multi cover palette: ${h.swatches}`);
      assert.ok(h.coloured > 0.5, `${mode}: the field carries colour`);
      assert.deepEqual(h.missing, [], `${mode}: swatch hues missing from the field`);
      assert.ok(h.near >= 0.6, `${mode}: only ${(h.near * 100).toFixed(0)}% of the field is in the album's hues`);
      await shot(`multi-${mode}`);
    }

    await setPlaying(true);
    assert.ok(await page.evaluate((sel) => window.bg.moves(sel), canvasOf(mode)), `playing ${mode} stood still`);
    await setPlaying(false);
    assert.ok(await still(mode, "before"), `${mode} kept moving after the pause`);

    // A page starved of frames for the whole fade shows a cut too: that
    // takes three fades in a row.
    let frames = 0;
    for (let tries = 0; tries < 3 && frames < 8; tries++) {
      await page.evaluate((sel) => window.bg.watch(sel), canvasOf(mode));
      cover = cover === "multi" ? "yellow" : "multi";
      await setCover(cover);
      assert.ok(await still(mode, "after"), `${mode} kept redrawing after the track change`);
      frames = await page.evaluate(() => window.bg.stop());
      assert.ok(await page.evaluate(() => window.bg.kept.before !== window.bg.kept.after), `${mode} ignored the new album`);
      if (mode === "ink") break;
      await page.evaluate(() => { window.bg.kept.before = window.bg.kept.after; });
    }
    if (mode !== "ink") assert.ok(frames >= 8, `${mode}: the palette cut over (${frames} distinct frames)`);
  }

  // Ink is dominated by its lead swatch while a field gives every swatch a
  // share, so a dark-led palette with bright second colours is brighter in a
  // field than in ink on that one cover. The guarantee is ink's envelope: a
  // field is never brighter behind the lyrics than ink is on the brightest
  // of these covers.
  const luminance = async () => {
    const png = await page.screenshot({ clip: lyricBox });
    return page.evaluate(async (b64) => {
      const img = await createImageBitmap(await (await fetch(`data:image/png;base64,${b64}`)).blob());
      const c = new OffscreenCanvas(img.width, img.height);
      const x = c.getContext("2d");
      x.drawImage(img, 0, 0);
      const d = x.getImageData(0, 0, img.width, img.height).data;
      const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      const L = [];
      for (let i = 0; i < d.length; i += 4) L.push(0.2126 * lin(d[i] / 255) + 0.7152 * lin(d[i + 1] / 255) + 0.0722 * lin(d[i + 2] / 255));
      L.sort((a, b) => a - b);
      return L[Math.floor(0.95 * L.length)];
    }, png.toString("base64"));
  };
  const p95 = {};
  for (const name of ["yellow", "pastel", "neon"]) {
    if (name !== cover) await setCover(name);
    p95[name] = {};
    for (const mode of MODES) {
      await setMode(mode);
      assert.ok(await still(mode), `${mode} kept redrawing over the ${name} cover`);
      p95[name][mode] = await luminance();
      if (mode !== "ink") await shot(`${name}-${mode}`);
    }
  }
  const inkMax = Math.max(...Object.values(p95).map((p) => p.ink));
  for (const [name, p] of Object.entries(p95)) {
    for (const mode of ["mesh", "aurora"]) {
      assert.ok(p[mode] <= inkMax, `${name}: ${mode} p95 luminance ${p[mode].toFixed(4)} > brightest ink ${inkMax.toFixed(4)}`);
    }
  }
}
