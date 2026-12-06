// Record the native loopback meter and the ink's on-screen motion over CDP.
//
//   $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=9222"
//   & src-tauri\target\release\strata.exe          # playing, ink backdrop
//   node scripts/perf/energy-log.mjs --seconds 60 --out energy.jsonl
//   node --experimental-strip-types scripts/perf/energy-replay.mjs energy.jsonl
//
// Writes JSON lines: {"k":"e","t":ms,"level":rms} for every `audio://energy`
// packet the backend emits, and {"k":"m","t":ms,"diff":x} every 100 ms: the
// mean absolute change of the ink canvas's pixels (0..255) since the
// previous sample, a stand-in for how fast the field moves on screen. `t`
// is the page's performance.now(). Both probes run in the page, so don't
// sample CPU at the same time, and reload the page before the next CPU
// sample: reading a canvas back repeatedly can move it off the GPU.
import { writeFile } from "node:fs/promises";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const seconds = Number(flag("--seconds", "30"));
const out = flag("--out", "energy.jsonl");

const list = await (await fetch("http://127.0.0.1:9222/json")).json();
const page = list.find((t) => t.type === "page" && /localhost:1420|tauri\.localhost/.test(t.url));
if (!page) throw new Error(`no Strata page target: ${list.map((t) => t.url).join(", ")}`);
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let id = 0;
const evaluate = (expression) =>
  new Promise((res, rej) => {
    const my = ++id;
    ws.addEventListener("message", function h(m) {
      const d = JSON.parse(m.data);
      if (d.id !== my) return;
      ws.removeEventListener("message", h);
      if (d.result?.exceptionDetails) rej(new Error(JSON.stringify(d.result.exceptionDetails).slice(0, 400)));
      else res(d.result?.result?.value);
    });
    ws.send(JSON.stringify({ id: my, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  });

// The Tauri event API without the bundled module: what @tauri-apps/api's
// listen() sends. The handler gets {event, id, payload}.
await evaluate(`(async () => {
  const T = window.__TAURI_INTERNALS__;
  const log = (window.__energyLog = { on: true, rows: [] });
  log.eventId = await T.invoke("plugin:event|listen", {
    event: "audio://energy",
    target: { kind: "Any" },
    handler: T.transformCallback((e) => {
      if (log.on) log.rows.push({ k: "e", t: performance.now(), level: e.payload.level });
    }),
  });
  let prev = null;
  log.timer = setInterval(() => {
    const el = document.querySelector(".ink-canvas");
    if (!el) return;
    const px = el.getContext("2d").getImageData(0, 0, el.width, el.height).data;
    if (prev && prev.length === px.length) {
      let sum = 0;
      for (let i = 0; i < px.length; i += 4) {
        sum += Math.abs(px[i] - prev[i]) + Math.abs(px[i + 1] - prev[i + 1]) + Math.abs(px[i + 2] - prev[i + 2]);
      }
      log.rows.push({ k: "m", t: performance.now(), diff: sum / (px.length / 4) / 3 });
    }
    prev = px;
  }, 100);
  return true;
})()`);
await new Promise((r) => setTimeout(r, seconds * 1000));
const rows = await evaluate(`(async () => {
  const log = window.__energyLog;
  log.on = false;
  clearInterval(log.timer);
  await window.__TAURI_INTERNALS__.invoke("plugin:event|unlisten", { event: "audio://energy", eventId: log.eventId });
  return log.rows;
})()`);
ws.close();
await writeFile(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const packets = rows.filter((r) => r.k === "e");
const live = packets.filter((r) => r.level > 0.001);
console.log(
  `${out}: ${packets.length} packets in ${seconds} s (${(packets.length / seconds).toFixed(1)}/s), ` +
    `${live.length} above silence, ${rows.length - packets.length} motion samples`,
);
