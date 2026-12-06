// End-to-end timing of the desktop-client pages: from the click in Strata's
// own UI (main webview, CDP :9222) to the page on screen: the later of the
// host's reveal (Strata's spotify-view://shown event, as the main webview
// receives it) and the first frame the client paints with the target page's
// own content (client CDP port). Both stamps are Date.now() on this machine.
//   node measure.mjs <client port> [rounds] [shotDir]
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [PORT, ROUNDS = "3", SHOTS] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(port, pick) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const t = list.find(pick);
  if (!t) throw new Error("no target on " + port);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) (pending.get(d.id)(d), pending.delete(d.id));
  };
  return {
    async eval(expression, timeoutMs = 15000) {
      const n = ++id;
      const r = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => (pending.delete(n), reject(new Error("timeout"))), timeoutMs);
        pending.set(n, (d) => (clearTimeout(timer), resolve(d)));
        ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
      });
      if (r.error) throw new Error(r.error.message);
      if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "threw");
      return r.result.result.value;
    },
    async send(method, params = {}) {
      const n = ++id;
      const r = await new Promise((resolve) => (pending.set(n, resolve), ws.send(JSON.stringify({ id: n, method, params }))));
      if (r.error) throw new Error(r.error.message);
      return r.result;
    },
    close: () => ws.close(),
  };
}

const main = await connect(9222, (t) => t.type === "page" && /tauri\.localhost/.test(t.url));
const spot = await connect(Number(PORT), (t) => t.type === "page" && t.url.includes("xpui"));

const panelOpen = () => main.eval(`!!document.querySelector(".spotify-panel")`);
async function closePanel() {
  if (!(await panelOpen())) return;
  await spot.eval(`document.getElementById("st-close")?.click()`).catch(() => {});
  for (let i = 0; i < 40 && (await panelOpen()); i++) await sleep(50);
}

/** `settleMs` after the panel closed: the preload re-runs once the canvas is
 *  back, as it would while the user listens. */
async function settle(settleMs) {
  await sleep(settleMs);
}

await main.eval(`(async () => {
  if (window.__strataShownHooked) return true;
  const I = window.__TAURI_INTERNALS__;
  const id = I.transformCallback(() => { window.__strataShown = Date.now(); });
  await I.invoke("plugin:event|listen", { event: "spotify-view://shown", target: { kind: "Any" }, handler: id });
  window.__strataShownHooked = true;
  return true;
})()`);

/** In the client page: a watcher resolving the first frame (rAF, so it only
 *  ticks once the page is visible) showing `target`'s own content. */
const arm = (target, container) => spot.eval(`(() => {
  const beforeEl = document.querySelector('.main-view-container [data-testid$="-page"]');
  // Already on the target (a preload left it there): its page counts as is.
  const already = ${target}.test(window.__strataDesk.state().path || "") && !window.__strataDesk.state().library;
  window.__strataWatch = new Promise((done) => {
    const started = performance.now();
    const ok = () => {
      const d = window.__strataDesk;
      if (!d || !document.documentElement.classList.contains("st-embed")) return false;
      const st = d.state();
      ${container === "library"
        ? `const sb = document.getElementById("Desktop_LeftSidebar_Id");
           return st.library && sb.checkVisibility() && sb.getBoundingClientRect().width > innerWidth / 2 && !!sb.querySelector('[role="row"] img[src]');`
        : `if (st.library || !${target}.test(st.path || "")) return false;
           ${container === "search"
             ? `return !!document.getElementById("st-find") && !!document.querySelector(".st-main");`
             : `const page = document.querySelector('.main-view-container [data-testid="${container}-page"]');
                return !!page && page.checkVisibility() && (page !== beforeEl || already) && !!page.querySelector('[data-testid="tracklist-row"], h1, img[src]');`}`}
    };
    const tick = () => (ok() ? done({ at: Date.now() }) : performance.now() - started > 8000 ? done({ timeout: true }) : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  });
  return true;
})()`);

// MODE=press (default): the pointer arrives, rests DWELL_MS, presses for
// HOLD_MS and releases, as a mouse does; the clock starts at the press.
// MODE=bare: a click alone (the keyboard's Enter), the clock at the click.
const MODE = process.env.MODE ?? "press";
const DWELL = Number(process.env.DWELL_MS ?? 150);
const HOLD = Number(process.env.HOLD_MS ?? 90);
const ACTIONS = {
  album: { el: `document.querySelector('button[title="Go to album"]')`, target: "/^\\/album\\//", container: "album" },
  artist: { el: `document.querySelector('button[title="Open artist page"]')`, target: "/^\\/artist\\//", container: "artist" },
  search: { click: `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`, target: "/^\\/search/", container: "search" },
  searchbtn: { el: `document.querySelector('.top-right-bar button[aria-label="Search"]')`, target: "/^\\/search/", container: "search" },
  library: { el: `document.querySelector('.top-right-bar button[aria-label="Library"]')`, target: "/./", container: "library" },
  // Inside Spotify's library (the panel open on it): its own rows.
  liked: { before: "libraryPanel", row: "Liked Songs", target: "/^\\/collection\\/tracks$/", container: "playlist" },
  playlist: { before: "libraryPanel", row: process.env.ROW ?? "My Playlist #7", target: "/^\\/playlist\\//", container: "playlist" },
};

/** In the client: hover, press and release the library row named `name`
 *  (real input events); resolves to the clock's start. */
async function pressRow(name) {
  const r = await spot.eval(`(() => { const row = [...document.querySelectorAll('#Desktop_LeftSidebar_Id [role="row"]')].find((x) => (x.innerText || "").includes(${JSON.stringify(name)})); if (!row) return null; const b = row.getBoundingClientRect(); return { x: b.x + b.width / 3, y: b.y + b.height / 2 }; })()`);
  if (!r) throw new Error("no library row " + name);
  await spot.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...r });
  await sleep(MODE === "bare" ? 0 : DWELL);
  const t = Date.now();
  await spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...r, button: "left", buttons: 1, clickCount: 1 });
  await sleep(MODE === "bare" ? 0 : HOLD);
  await spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...r, button: "left", buttons: 0, clickCount: 1 });
  return t;
}

/** In the main webview: hover, press, release `el` (or click it bare);
 *  resolves to the clock's start. */
const press = (el) => `(async () => {
  const el = ${el};
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const pe = (type) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "mouse", isPrimary: true, button: 0, buttons: type === "pointerdown" ? 1 : 0 }));
  if (${JSON.stringify(MODE)} === "bare") { const t = Date.now(); el.click(); return t; }
  pe("pointerover");
  await wait(${DWELL});
  const t = Date.now();
  pe("pointerdown");
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  await wait(${HOLD});
  pe("pointerup");
  el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }));
  el.click();
  return t;
})()`;

async function run(name) {
  const a = ACTIONS[name];
  await closePanel();
  await settle(Number(process.env.SETTLE_MS ?? 6000));
  if (a.before === "libraryPanel") {
    await main.eval(`window.__strataShown = 0`);
    await main.eval(`document.querySelector('.top-right-bar button[aria-label="Library"]').click()`);
    for (let i = 0; i < 60 && !(await main.eval("window.__strataShown")); i++) await sleep(100);
    await sleep(600);
  }
  await arm(a.target, a.container);
  await main.eval(`window.__strataShown = 0`);
  const t0 = a.row ? await pressRow(a.row) : await main.eval(a.el ? press(a.el) : `(() => { const t = Date.now(); ${a.click}; return t; })()`);
  const r = await spot.eval(`window.__strataWatch`, 12000);
  let ms;
  if (a.row) {
    // In-page: the panel is on screen already; the page's own frame counts.
    ms = r.timeout ? "timeout(content)" : `${r.at - t0}`;
  } else {
    let shown = 0;
    for (let i = 0; i < 100 && !(shown = await main.eval("window.__strataShown")); i++) await sleep(20);
    ms = r.timeout || !shown ? `timeout(${r.timeout ? "content" : "reveal"})` : `${Math.max(r.at, shown) - t0}${r.at > shown ? "c" : ""}`;
  }
  if (SHOTS) {
    await sleep(400);
    execFileSync("powershell", ["-NoProfile", "-File", fileURLToPath(new URL("../window-shot.ps1", import.meta.url)), "-Out", `${SHOTS}/${name}.png`]);
  }
  return ms;
}

const results = {};
for (let round = 1; round <= Number(ROUNDS); round++) {
  for (const name of Object.keys(ACTIONS)) {
    const ms = await run(name);
    (results[name] ??= []).push(ms);
    console.log(`round ${round} ${name.padEnd(9)} ${ms} ms`);
    await sleep(700);
  }
}
await closePanel();
console.log(JSON.stringify(results));
main.close();
spot.close();
process.exit(0);
