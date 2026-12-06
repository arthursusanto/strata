// What Strata's main webview shows: its visible text, briefly.
const list = await (await fetch("http://127.0.0.1:9222/json")).json();
const t = list.find((t) => t.type === "page" && /tauri\.localhost/.test(t.url));
const ws = new WebSocket(t.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
const expr = process.argv[2] ?? `document.body.innerText.slice(0, 600)`;
ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true, awaitPromise: true } }));
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) { console.log(JSON.stringify(d.result.result?.value ?? d.result)); process.exit(0); } };
