// Measure how often the backdrop (ink, living gradient or aurora — whichever
// is selected) actually redraws and how often the compositor presents a
// frame, in the running Strata window.
//
// Launch Strata with a CDP port first (PowerShell):
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   & "path\to\Strata.exe"
// then:
//   node scripts/perf/ink-frames.mjs [--seconds 10] [--port 9222] [--names]
//
// Two independent sources are combined over the same window:
//   1. In-page probe: hooks CanvasRenderingContext2D.clearRect and
//      putImageData on the backdrop canvas (every ink frame starts with a
//      clearRect, every mesh/aurora frame ends with a putImageData) and
//      runs a requestAnimationFrame loop, so it reports the backdrop redraw
//      interval distribution and the display's rAF cadence, plus the page's
//      visibility/focus state and viewport.
//   2. CDP Tracing (devtools.timeline.frame + cc/benchmark): the renderer's
//      compositor DrawFrame events (frames actually submitted to the screen,
//      with their interval distribution), DroppedFrame, main-thread commits
//      and layouts, and PipelineReporter outcomes (presented / dropped / no
//      update). `--names` dumps the trace event histogram, useful when a
//      Chromium update renames events; `--trace-out f.json` saves the raw
//      trace for chrome://tracing.
//
// The probe's rAF loop and tracing add a little overhead of their own, so
// take CPU/GPU numbers from scripts/perf/proc-sample.ps1 in a separate run.

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const seconds = Number(arg("--seconds", "10"));
const port = arg("--port", "9222");
const dumpNames = process.argv.includes("--names");
const traceOut = arg("--trace-out", null);

const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const page =
  targets.find((t) => t.type === "page" && /localhost:1420|tauri\.localhost/.test(t.url)) ??
  targets.find((t) => t.type === "page" && !/devtools/.test(t.url));
if (!page) {
  console.error("no Strata page target; targets:", targets.map((t) => `${t.type}:${t.url}`));
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 1;
const pending = new Map();
const traceEvents = [];
let tracingDone;
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id != null) {
    pending.get(d.id)?.(d);
    pending.delete(d.id);
  } else if (d.method === "Tracing.dataCollected") {
    traceEvents.push(...d.params.value);
  } else if (d.method === "Tracing.tracingComplete") {
    tracingDone?.();
  }
};
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = nextId++;
    pending.set(id, (d) => (d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });

const probe = `new Promise((resolve) => {
  const seconds = ${seconds};
  const proto = CanvasRenderingContext2D.prototype;
  const origClear = proto.clearRect;
  const origPut = proto.putImageData;
  const draws = [];
  const backdrop = (c) => c && c.parentElement && c.parentElement.classList.contains("app-wash");
  proto.clearRect = function (...a) {
    if (backdrop(this.canvas)) draws.push(performance.now());
    return origClear.apply(this, a);
  };
  proto.putImageData = function (...a) {
    if (backdrop(this.canvas)) draws.push(performance.now());
    return origPut.apply(this, a);
  };
  const frames = [];
  const t0 = performance.now();
  const loop = (t) => {
    frames.push(t);
    if (t - t0 < seconds * 1000) requestAnimationFrame(loop);
    else finish();
  };
  requestAnimationFrame(loop);
  // If rAF never fires (hidden document) still report after the window.
  setTimeout(finish, seconds * 1000 + 1500);
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    proto.clearRect = origClear;
    proto.putImageData = origPut;
    const el = document.querySelector(".app-wash > canvas");
    resolve({
      frames, draws,
      hidden: document.hidden, focus: document.hasFocus(), dpr: devicePixelRatio,
      viewport: [innerWidth, innerHeight],
      mode: (document.querySelector(".app-wash")?.className.match(/app-wash--(\\w+)/) ?? [])[1] ?? null,
      canvas: el ? [el.width, el.height] : null,
    });
  }
})`;

const stats = (times) => {
  const gaps = [];
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
  if (gaps.length === 0) return null;
  const sorted = [...gaps].sort((a, b) => a - b);
  const q = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  const span = (times[times.length - 1] - times[0]) / 1000;
  return {
    count: times.length,
    hz: +(gaps.length / span).toFixed(2),
    median_ms: +q(0.5).toFixed(2),
    p95_ms: +q(0.95).toFixed(2),
    max_ms: +q(1).toFixed(2),
    over_25ms: gaps.filter((g) => g > 25).length,
    over_40ms: gaps.filter((g) => g > 40).length,
  };
};

const categories = [
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline",
  "benchmark",
  "viz",
].join(",");
const traced = new Promise((res) => (tracingDone = res));
await send("Tracing.start", { categories, transferMode: "ReportEvents" });
const r = await send("Runtime.evaluate", { expression: probe, awaitPromise: true, returnByValue: true });
await send("Tracing.end");
await traced;
ws.close();

const out = r.result.value;
const result = {
  seconds,
  hidden: out.hidden,
  focus: out.focus,
  dpr: out.dpr,
  viewport: out.viewport,
  backdrop: out.mode,
  canvas: out.canvas,
  raf: stats(out.frames),
  backdrop_draws: stats(out.draws),
};

// Trace: the renderer is the process that draws compositor frames. Only
// begin/instant phases are counted, so B/E duration pairs are not doubled.
const byPid = new Map();
const names = new Map();
for (const e of traceEvents) {
  names.set(e.name, (names.get(e.name) ?? 0) + 1);
  if (e.name === "DrawFrame") byPid.set(e.pid, (byPid.get(e.pid) ?? 0) + 1);
}
const renderer = [...byPid.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
if (renderer != null) {
  const mine = traceEvents.filter((e) => e.pid === renderer && "XIbBn".includes(e.ph));
  const count = (n) => mine.filter((e) => e.name === n).length;
  const draws = mine.filter((e) => e.name === "DrawFrame").map((e) => e.ts / 1000).sort((a, b) => a - b);
  const pipeline = {};
  for (const e of mine) {
    if (e.name !== "PipelineReporter") continue;
    const state = e.args?.frame_reporter?.state ?? "unknown";
    pipeline[state] = (pipeline[state] ?? 0) + 1;
  }
  result.trace = {
    renderer_pid: renderer,
    draw_frames: stats(draws),
    dropped_frames: count("DroppedFrame"),
    main_commits: count("ProxyImpl::Commit"),
    layouts: count("LocalFrameView::layout"),
    pipeline,
  };
}
if (traceOut) (await import("node:fs")).writeFileSync(traceOut, JSON.stringify({ traceEvents }));
if (dumpNames) result.trace_names = Object.fromEntries([...names.entries()].sort((a, b) => b[1] - a[1]));
console.log(JSON.stringify(result, null, 2));
