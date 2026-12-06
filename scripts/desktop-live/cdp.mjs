// Minimal CDP helper for the Spotify desktop client's xpui page.
export async function xpui(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const t = list.find((x) => x.type === "page" && x.url.includes("xpui"));
  if (!t) throw new Error("no xpui target");
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) (pending.get(d.id)(d), pending.delete(d.id));
    else if (d.method) for (const fn of listeners.get(d.method) ?? []) fn(d.params);
  };
  const s = {
    send(method, params = {}, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const n = ++id;
        const timer = setTimeout(() => (pending.delete(n), reject(new Error("timeout " + method))), timeoutMs);
        pending.set(n, (d) => (clearTimeout(timer), d.error ? reject(new Error(d.error.message)) : resolve(d.result)));
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    },
    async eval(expression, timeoutMs) {
      const r = await s.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails));
      return r.result.value;
    },
    on: (m, fn) => listeners.set(m, [...(listeners.get(m) ?? []), fn]),
    close: () => ws.close(),
  };
  return s;
}
