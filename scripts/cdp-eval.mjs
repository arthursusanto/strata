// Evaluate a JS expression in the running Strata WebView via CDP.
// Usage: node cdp-eval.mjs "<expression>"

const expr = process.argv[2];
const list = await (await fetch("http://127.0.0.1:9222/json")).json();
// Prefer the Strata window: the artist popout (open.spotify.com) is also a
// "page" target and must not swallow evals meant for the app.
const page =
  list.find((t) => t.type === "page" && /localhost:1420|tauri\.localhost/.test(t.url)) ??
  list.find((t) => t.type === "page" && !/devtools/.test(t.url));
if (!page) {
  console.error("no page target; targets:", list.map((t) => `${t.type}:${t.url}`));
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
const result = await new Promise((res) => {
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id === 1) res(d.result);
  };
  ws.send(
    JSON.stringify({
      id: 1,
      method: "Runtime.evaluate",
      params: { expression: expr, returnByValue: true, awaitPromise: true },
    }),
  );
});
console.log(JSON.stringify(result?.result?.value ?? result, null, 2));
ws.close();
