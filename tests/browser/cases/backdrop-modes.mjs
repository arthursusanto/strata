// Mesh ("Living gradient") and aurora backdrops, against ink: each paints
// with the playing album's palette (the real extractor, over synthetic
// covers), holds a pixel-identical still frame while paused, moves on the
// capped rAF clock while playing, cross-fades on a track change and then
// stops, and keeps lyrics within the legibility ink already ships. Logs
// the headless per-frame cost of each mode.
const svg = (body) =>
  "data:image/svg+xml," +
  encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640">${body}</svg>`);
const COVERS = {
  fixture: null, // the fixture's own dark teal art
  multi: svg('<rect width="320" height="320" fill="#d9304a"/><rect x="320" width="320" height="320" fill="#2b8fd9"/><rect y="320" width="320" height="320" fill="#3fae5a"/><rect x="320" y="320" width="320" height="320" fill="#f0c040"/>'),
  yellow: svg('<rect width="640" height="640" fill="#f2c53d"/><circle cx="330" cy="360" r="150" fill="#3a2a10"/><rect x="60" y="60" width="180" height="40" fill="#fff6e0"/>'),
  pastel: svg('<rect width="640" height="640" fill="#ece6f2"/><circle cx="240" cy="260" r="170" fill="#c8a8e0"/><circle cx="430" cy="420" r="140" fill="#f5c9b8"/>'),
  darkred: svg('<rect width="640" height="640" fill="#4a0c10"/><path d="M80 560 L320 90 L560 560Z" fill="#a3222b"/>'),
  neon: svg('<rect width="640" height="640" fill="#120a24"/><circle cx="200" cy="220" r="150" fill="#ff2fb3"/><circle cx="450" cy="430" r="150" fill="#22e0ff"/>'),
};
const FIELDS = ["mesh", "aurora"];

export default async function ({ page, assert, shot, wait }) {
  // Every backdrop frame: ink starts with clearRect, the fields end with
  // putImageData (the ink pools are offscreen canvases, never counted).
  await page.evaluate(() => {
    window.audit.bgDraws = 0;
    const proto = CanvasRenderingContext2D.prototype;
    for (const name of ["clearRect", "putImageData"]) {
      const orig = proto[name];
      proto[name] = function (...a) {
        if (this.canvas.closest?.(".app-wash")) window.audit.bgDraws++;
        return orig.apply(this, a);
      };
    }
    window.audit.item = window.audit.tracks[0];
  });
  const draws = () => page.evaluate(() => window.audit.bgDraws);
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      const n = await draws();
      await wait(400);
      if ((await draws()) === n) return;
    }
    throw new Error("backdrop kept redrawing while paused");
  };
  const setMode = async (mode) => {
    await page.evaluate((m) => window.audit.ui.getState().setBackdropMode(m), mode);
    await page.locator(mode === "ink" ? ".ink-canvas" : `.field-canvas--${mode}`).waitFor();
  };
  const setPlaying = (on) =>
    page.evaluate((on) => window.audit.snapshot({ item: window.audit.item, is_playing: on }), on);
  // A different track (the player keeps the old object for the same id) with
  // the given cover; the palette pipeline runs on it exactly as in the app.
  const setCover = async (name) => {
    const url = await page.evaluate(([name, url]) => {
      const t = window.audit.tracks[0];
      const id = `AuditCover${name}`;
      window.audit.item = url
        ? { ...t, id, uri: `spotify:track:${id}`, album: { ...t.album, id, images: [{ url, width: 640, height: 640 }] } }
        : t;
      window.audit.snapshot({ item: window.audit.item, is_playing: false });
      return window.audit.item.album.images[0].url;
    }, [name, COVERS[name]]);
    await page.waitForFunction((url) => window.audit.palette.getState().coverUrl === url, url);
  };
  const canvasData = (mode) =>
    page.evaluate((mode) => document.querySelector(`.field-canvas--${mode}`).toDataURL(), mode);
  const lyricBox = await page.locator(".lyrics-scroll").boundingBox();

  // ---- Album colours ---------------------------------------------------------
  // Over a four-colour cover every swatch hue shows up in the field, and the
  // field is mostly made of those hues (mixing between neighbours aside).
  await setCover("multi");
  const swatchHues = await page.evaluate(() =>
    window.audit.palette.getState().swatches.map((s) => Number(/hsl\(([\d.]+)/.exec(s)[1])),
  );
  assert.ok(swatchHues.length >= 4, `multi cover palette: ${swatchHues}`);
  for (const mode of FIELDS) {
    await setMode(mode);
    await settle();
    const px = await page.evaluate((mode) => {
      const el = document.querySelector(`.field-canvas--${mode}`);
      return { w: el.width, h: el.height, data: Array.from(el.getContext("2d").getImageData(0, 0, el.width, el.height).data) };
    }, mode);
    assert.equal(px.w, mode === "mesh" ? 64 : 96, `${mode} canvas width`);
    const hues = [];
    for (let i = 0; i < px.data.length; i += 4) {
      const [r, g, b] = [px.data[i] / 255, px.data[i + 1] / 255, px.data[i + 2] / 255];
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      if (max - min < 0.06) continue; // too grey to carry a hue
      const d = max - min;
      let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      hues.push((h * 60 + 360) % 360);
    }
    const dist = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
    assert.ok(hues.length > px.w * px.h * 0.5, `${mode}: the field carries colour`);
    for (const sh of swatchHues) {
      const share = hues.filter((h) => dist(h, sh) <= 15).length / hues.length;
      assert.ok(share >= 0.01, `${mode}: swatch hue ${sh} missing (${(share * 100).toFixed(1)}%)`);
    }
    const near = hues.filter((h) => swatchHues.some((sh) => dist(h, sh) <= 20)).length / hues.length;
    assert.ok(near >= 0.6, `${mode}: only ${(near * 100).toFixed(0)}% of the field is in the album's hues`);
    await shot(`multi-${mode}`);
  }

  // ---- Paused: one still frame -------------------------------------------------
  await page.addStyleTag({ content: ".lyrics-scroll { visibility: hidden !important; }" });
  for (const mode of FIELDS) {
    await setMode(mode);
    await settle();
    const before = await draws();
    const frame = await canvasData(mode);
    const capture = await page.screenshot({ clip: lyricBox });
    await wait(600);
    assert.equal(await draws(), before, `paused ${mode} must not redraw`);
    assert.equal(await canvasData(mode), frame, `paused ${mode} must be pixel-stable`);
    assert.ok(capture.equals(await page.screenshot({ clip: lyricBox })), `paused ${mode} capture changed`);
  }

  // ---- Playing: capped motion; pause freezes it again ------------------------
  for (const mode of FIELDS) {
    await setMode(mode);
    await settle();
    await setPlaying(true);
    await wait(300);
    const start = await draws();
    const moving = await canvasData(mode);
    await wait(1000);
    const perSecond = (await draws()) - start;
    assert.ok(perSecond >= 10 && perSecond <= 62, `${mode}: expected a capped loop, got ${perSecond} frames/s`);
    assert.notEqual(await canvasData(mode), moving, `playing ${mode} must move`);
    await setPlaying(false);
    await settle();
    const frozen = await canvasData(mode);
    await wait(400);
    assert.equal(await canvasData(mode), frozen, `${mode} must freeze on pause`);
  }

  // ---- Track change: a cross-fade, not a cut, and it lands on a still -------
  for (const mode of FIELDS) {
    await setMode(mode);
    await setCover("multi");
    await settle();
    const from = await canvasData(mode);
    const startDraws = await draws();
    await setCover("yellow");
    await wait(500);
    const mid = await canvasData(mode);
    await settle();
    const to = await canvasData(mode);
    const fadeDraws = (await draws()) - startDraws;
    assert.ok(mid !== from && mid !== to && from !== to, `${mode}: no intermediate cross-fade frame`);
    assert.ok(fadeDraws >= 8, `${mode}: the palette cut over in ${fadeDraws} frames`);
  }

  // ---- Lyric contrast: never brighter behind the lyrics than ink gets ------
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
  // White text against the brightest 5% behind the lyric column. Ink is
  // dominated by its lead swatch while a field gives every swatch a share,
  // so a dark-led palette with bright second colours is brighter in a field
  // than in ink on that one cover (the neon discs; the real Graduation cover
  // measured mesh 1.32× ink before any palette change). The guarantee is
  // ink's envelope: a field is never brighter behind the lyrics than ink is
  // on the brightest of these covers.
  const contrast = {};
  const p95s = {};
  for (const cover of Object.keys(COVERS)) {
    await setCover(cover);
    const p95 = {};
    for (const mode of ["ink", ...FIELDS]) {
      await setMode(mode);
      await settle();
      p95[mode] = await luminance();
      if (mode !== "ink") await shot(`${cover}-${mode}`);
    }
    p95s[cover] = p95;
    contrast[cover] = Object.fromEntries(FIELDS.map((m) => [m, +(p95[m] / p95.ink).toFixed(2)]));
  }
  console.log("     lyric-region p95 luminance vs ink:", JSON.stringify(contrast));
  const inkMax = Math.max(...Object.values(p95s).map((p) => p.ink));
  for (const [cover, p95] of Object.entries(p95s)) {
    for (const mode of FIELDS) {
      assert.ok(p95[mode] <= inkMax, `${cover}: ${mode} p95 luminance ${p95[mode].toFixed(4)} > brightest ink ${inkMax.toFixed(4)}`);
    }
  }

  // ---- Headless cost per presented backdrop frame ----------------------------
  // JS time of the rAF callbacks that drew (skipped callbacks excluded).
  await page.evaluate(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.audit.drawMs = [];
    window.requestAnimationFrame = (cb) =>
      raf((t) => {
        const n = window.audit.bgDraws;
        const s = performance.now();
        cb(t);
        if (window.audit.bgDraws > n) window.audit.drawMs.push(performance.now() - s);
      });
  });
  // Main-thread totals too: ink's drawImage calls only record, and their
  // raster lands in the canvas flush, outside the callback's own time.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () =>
    Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  await setCover("multi");
  const cost = {};
  for (const mode of ["ink", ...FIELDS]) {
    await setMode(mode);
    await setPlaying(true);
    await wait(400);
    await page.evaluate(() => { window.audit.drawMs.length = 0; });
    const start = await draws();
    const m0 = await metrics();
    await wait(2000);
    const m1 = await metrics();
    const ms = (await page.evaluate(() => window.audit.drawMs.slice())).sort((a, b) => a - b);
    const size = await page.evaluate((m) => {
      const el = document.querySelector(m === "ink" ? ".ink-canvas" : `.field-canvas--${m}`);
      return `${el.width}x${el.height}`;
    }, mode);
    const perSecond = (name) => +(((m1[name] - m0[name]) * 1000) / ((m1.Timestamp - m0.Timestamp) || 1)).toFixed(1);
    cost[mode] = {
      canvas: size,
      fps: +(((await draws()) - start) / 2).toFixed(1),
      median_ms: +ms[Math.floor(ms.length / 2)].toFixed(2),
      p95_ms: +ms[Math.floor(ms.length * 0.95)].toFixed(2),
      task_ms_per_s: perSecond("TaskDuration"),
      script_ms_per_s: perSecond("ScriptDuration"),
    };
    await setPlaying(false);
    await settle();
  }
  console.log("     backdrop frame cost (headless):", JSON.stringify(cost));
  for (const mode of FIELDS) {
    assert.ok(cost[mode].median_ms <= 2, `${mode} frame work ${cost[mode].median_ms}ms`);
    assert.ok(cost[mode].task_ms_per_s <= cost.ink.task_ms_per_s, `${mode} main thread busier than ink`);
  }
}
