// Screenshot the running Strata WebView via CDP, optionally evaluating an
// expression first. Usage: node cdp-shot.mjs out.png ["expression"]

import { writeFileSync } from "node:fs";

const out = process.argv[2];
const expr = process.argv[3];
const list = await (await fetch("http://127.0.0.1:9222/json")).json();
// Prefer the Strata window (see cdp-eval.mjs).
const page =
  list.find((t) => t.type === "page" && /localhost:1420|tauri\.localhost/.test(t.url)) ??
  list.find((t) => t.type === "page" && !/devtools/.test(t.url));
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 1;
function send(method, params) {
  const id = nextId++;
  return new Promise((res) => {
    const h = (m) => {
      const d = JSON.parse(m.data);
      if (d.id === id) {
        ws.removeEventListener("message", h);
        res(d.result);
      }
    };
    ws.addEventListener("message", h);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
if (expr) {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
  console.log("eval:", JSON.stringify(r?.result?.value ?? r).slice(0, 300));
  await new Promise((r2) => setTimeout(r2, 400));
}
const shot = await send("Page.captureScreenshot", { format: "png" });
writeFileSync(out, Buffer.from(shot.data, "base64"));
console.log("saved", out);
ws.close();
