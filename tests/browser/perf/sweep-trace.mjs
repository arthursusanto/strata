// What the word sweep costs per second, from CDP traces: Rap God's densest
// passage (about 13 timed words a second) playing for 6 s over the ink
// backdrop, once per technique (SWEEP_MODE, localStorage "strata.wordSweep")
// and once line by line (no word fill) for reference. Counted: frames
// drawn, style recalcs, layouts, paints and raster tasks, and the time of
// paint, raster (worker threads), style and the animation-frame callbacks
// (the frame clock: field, lyric clock, sweep), in ms per second; then the
// drawing layers mid-line and their pixels (GPU memory at 4 bytes a pixel). Not a pass/fail gate beyond the shape that matters
// (the compositor sweep must not raster per frame); the numbers go to the
// log. Run it on the GPU, as WebView2 renders, for ~60 frames/s:
//
//   npm run smoke -- --dir perf --gpu
import { reboot, watchBoots } from "../connect.mjs";
import { asLyrics, richsyncTracks } from "../sweep.mjs";

const MODES = [
  { name: "gradient 10Hz (old)", sweep: "gradient" },
  { name: "gradient 60Hz (naive)", sweep: "gradient60" },
  { name: "compositor 60Hz (new)", sweep: "compositor" },
  { name: "line by line (ref.)", sweep: "compositor", lineByLine: true },
];
const SECONDS = 6;

export default async function ({ page, assert, geometry }) {
  const tracks = await richsyncTracks();
  const rapGod = tracks.find((t) => t.track === "Rap God" && t.lines[0].time_ms === 37870);
  const item = { ...(await page.evaluate(() => window.audit.playback.item)), id: "TraceRapGod", uri: "spotify:track:TraceRapGod", duration_ms: rapGod.duration_ms };
  const playback = { ...(await page.evaluate(() => window.audit.defaults.playback)), item, is_playing: true, progress_ms: 37_500 };
  await watchBoots(page);
  const rows = [];
  for (const mode of MODES) {
    await page.evaluate((m) => localStorage.setItem("strata.wordSweep", m), mode.sweep);
    await reboot(page, { lyrics: asLyrics(rapGod), playback });
    await page.locator(".lyric-line--active").waitFor();
    await page.evaluate((on) => window.audit.ui.getState().setWordSync(on), !mode.lineByLine);
    await page.evaluate(() => document.fonts.ready);
    // From just before the passage's first line, so the trace runs through
    // its words and the change to the next line (41.9 s).
    await page.evaluate((p) => window.audit.snapshot(p), { ...playback, progress_ms: 37_900 });
    await page.waitForTimeout(800);

    const cdp = await page.context().newCDPSession(page);
    const events = [];
    cdp.on("Tracing.dataCollected", (e) => events.push(...e.value));
    const complete = new Promise((r) => cdp.once("Tracing.tracingComplete", r));
    await cdp.send("Tracing.start", {
      traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.frame", "cc", "blink"] },
      transferMode: "ReportEvents",
    });
    await page.waitForTimeout(SECONDS * 1000);
    await cdp.send("Tracing.end");
    await complete;
    // The composited layers mid-line, and the pixels they hold (drawing
    // layers' area at the device scale: GPU memory, at ~4 bytes a pixel).
    const tree = new Promise((r) => cdp.once("LayerTree.layerTreeDidChange", (e) => r(e.layers ?? [])));
    await cdp.send("LayerTree.enable");
    const layers = await tree;
    await cdp.send("LayerTree.disable");
    await cdp.detach();
    const drawing = layers.filter((l) => l.drawsContent);
    const layerMB = (drawing.reduce((a, l) => a + l.width * l.height, 0) * geometry.dpr ** 2 * 4) / 2 ** 20;

    const count = {};
    const ms = {};
    for (const e of events) {
      if (e.name === "DrawFrame" && (e.ph === "I" || e.ph === "i")) count.DrawFrame = (count.DrawFrame ?? 0) + 1;
      if (e.ph !== "X" && e.ph !== "B") continue;
      count[e.name] = (count[e.name] ?? 0) + 1;
      if (e.ph === "X") ms[e.name] = (ms[e.name] ?? 0) + (e.dur ?? 0) / 1000;
    }
    const per = (name) => (count[name] ?? 0) / SECONDS;
    const row = {
      mode: mode.name,
      frames: per("DrawFrame"),
      style: per("UpdateLayoutTree"),
      layout: per("Layout"),
      paint: per("Paint"),
      raster: per("RasterTask"),
      paintMs: (ms.Paint ?? 0) / SECONDS,
      rasterMs: (ms.RasterTask ?? 0) / SECONDS,
      styleMs: (ms.UpdateLayoutTree ?? 0) / SECONDS,
      rafMs: (ms.FireAnimationFrame ?? 0) / SECONDS,
      layers: drawing.length,
      layerMB,
    };
    rows.push(row);
  }
  const f = (n) => n.toFixed(1).padStart(6);
  console.log(`     ${geometry.name}, per second over ${SECONDS} s (Rap God 37.9 s on, playing, ink):`);
  console.log("     mode                       frames  style  layout  paint  raster  paint-ms  raster-ms  style-ms  rAF-ms  layers  layer-MB");
  for (const r of rows) console.log(`     ${r.mode.padEnd(26)} ${f(r.frames)} ${f(r.style)} ${f(r.layout)}  ${f(r.paint)} ${f(r.raster)}    ${f(r.paintMs)}     ${f(r.rasterMs)}    ${f(r.styleMs)}  ${f(r.rafMs)}  ${String(r.layers).padStart(6)}    ${f(r.layerMB)}`);

  // The shape that matters: the new sweep paints and rasters no more than
  // line-by-line lyrics plus a little (the feather's mask at the ends of
  // visual lines), while the naive 60Hz gradient rasters about every frame.
  const [, naive, compositor, lines] = rows;
  assert.ok(naive.raster > 0.8 * naive.frames, `the naive 60Hz gradient rastered ${naive.raster}/s over ${naive.frames} frames/s`);
  for (const what of ["paint", "raster"]) {
    assert.ok(compositor[what] < lines[what] + 0.25 * compositor.frames, `the compositor sweep: ${what} ${compositor[what]}/s against line by line's ${lines[what]}/s`);
  }
}
