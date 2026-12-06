// End-to-end flows of the desktop-client pages, driven through Strata's main
// webview (CDP :9222) and the client page (its own port), with real input
// events in the client (CDP Input). Never starts playback.
//   node flows.mjs <client port> [flow ...]
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { xpui } from "./cdp.mjs";

const [PORT, ...ONLY] = process.argv.slice(2);
const D = fileURLToPath(new URL(".", import.meta.url)).replace(/[\\/]+$/, "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mainPage() {
  const list = await (await fetch("http://127.0.0.1:9222/json")).json();
  const t = list.find((x) => x.type === "page" && /tauri\.localhost/.test(x.url));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pending.has(d.id)) (pending.get(d.id)(d), pending.delete(d.id));
  };
  return {
    async eval(expression) {
      const n = ++id;
      const d = await new Promise((r) => (pending.set(n, r), ws.send(JSON.stringify({ id: n, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }))));
      if (d.result?.exceptionDetails) throw new Error(d.result.exceptionDetails.exception?.description);
      return d.result.result.value;
    },
    close: () => ws.close(),
  };
}

const main = await mainPage();
const spot = await xpui(Number(PORT));
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ": " + detail : ""}`);
};

const panelOpen = () => main.eval(`!!document.querySelector(".spotify-panel")`);
const state = () => spot.eval(`window.__strataDesk.state()`);
const embedOn = () => spot.eval(`document.documentElement.classList.contains("st-embed")`);
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(50);
  }
  return false;
}
/** Strata's window tree: its host, and Spotify's window inside it. */
function tree() {
  const lines = execFileSync("powershell", ["-NoProfile", "-File", `${D}/children.ps1`]).toString().split(/\r?\n/).filter(Boolean);
  const pid = (l) => /pid=(\d+)/.exec(l)?.[1];
  const strata = pid(lines[0]);
  const host = lines.find((l) => l.includes("StrataSpotifyHost")) ?? null;
  const hostHwnd = host ? host.trim().split(/ +/)[0] : null;
  // Spotify's main window: a Chrome_WidgetWin_1 of another process whose
  // parent is the host.
  const client = lines.find((l) => l.trim().endsWith("Chrome_WidgetWin_1") && pid(l) !== strata && hostHwnd && l.includes(`parent=${hostHwnd} `)) ?? null;
  const rect = (l) => (l ? /rect=\((-?\d+),(-?\d+) (\d+)x(\d+)\)/.exec(l).slice(1).map(Number) : null);
  return { main: rect(lines[0]), host: rect(host), client: rect(client), hostVisible: !!host && /vis=1/.test(host), embedded: !!client };
}
const hostVisible = () => tree().hostVisible;
async function closePanel() {
  if (!(await panelOpen())) return;
  await main.eval(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  await spot.eval(`document.getElementById("st-close")?.click()`).catch(() => {});
  await until(async () => !(await panelOpen()));
  await sleep(300);
}
async function openFromCanvas(title) {
  await closePanel();
  await main.eval(`document.querySelector('button[title="${title}"]').click()`);
  await until(panelOpen);
  // revealed: the host visible
  return until(async () => hostVisible(), 3000);
}
async function key(k, mods = 0, code, vk) {
  for (const type of ["rawKeyDown", "keyUp"]) {
    await spot.send("Input.dispatchKeyEvent", { type, key: k, code: code ?? k, modifiers: mods, windowsVirtualKeyCode: vk ?? 0 });
  }
}
/** A real side-button press (CDP can't make one here): window messages
 *  posted to the client's render widget. */
async function mouseButton(button) {
  execFileSync("powershell", ["-NoProfile", "-File", `${D}/xbutton.ps1`, "-Button", button === "back" ? "1" : "2"]);
  await sleep(150);
}
async function clickAt(sel) {
  const r = await spot.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.x + Math.min(b.width / 2, 20), y: b.y + b.height / 2 }; })()`);
  if (!r) return false;
  await spot.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...r });
  await spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...r, button: "left", buttons: 1, clickCount: 1 });
  await spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...r, button: "left", buttons: 0, clickCount: 1 });
  return true;
}

const FLOWS = {
  async escape() {
    check("escape: album opens", await openFromCanvas("Go to album"));
    await key("Escape", 0, "Escape", 27);
    check("escape: panel closes", await until(async () => !(await panelOpen())));
    check("escape: host hidden", await until(async () => !hostVisible(), 2000));
  },
  async ctrlk() {
    await openFromCanvas("Go to album");
    await key("k", 2, "KeyK", 75);
    check("ctrl+k: search page", await until(async () => /^\/search/.test((await state()).path) && (await panelOpen())));
    check("ctrl+k: search box", await spot.eval(`!!document.getElementById("st-find-input")`));
    await key("k", 2, "KeyK", 75);
    check("ctrl+k again: closes", await until(async () => !(await panelOpen())));
  },
  async typing() {
    await closePanel();
    await main.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
    await until(panelOpen);
    await until(async () => hostVisible(), 3000);
    const focused = await spot.eval(`document.activeElement && document.activeElement.id`);
    check("typing: search box has the page's focus", focused === "st-find-input", focused);
    await spot.eval(`document.getElementById("st-find-input").focus()`);
    await spot.send("Input.insertText", { text: "daft punk" });
    check("typing: routes to the query", await until(async () => decodeURIComponent((await state()).path) === "/search/daft punk", 3000), (await state()).path);
    await key("Escape", 0, "Escape", 27);
    check("typing: escape in the box closes", await until(async () => !(await panelOpen())));
  },
  async backforward() {
    await openFromCanvas("Go to album");
    const clicked = await clickAt('[data-testid="album-page"] a[href^="/artist/"]');
    check("back: an artist link in the page", clicked);
    check("back: the page browses to the artist", await until(async () => /^\/artist\//.test((await state()).path)), (await state()).path);
    check("back: depth 1", (await state()).depth === 1);
    await mouseButton("back");
    check("back: the mouse's back returns to the album", await until(async () => /^\/album\//.test((await state()).path)), (await state()).path);
    check("back: still open", await panelOpen());
    await mouseButton("forward");
    check("forward: the mouse's forward returns to the artist", await until(async () => /^\/artist\//.test((await state()).path)), (await state()).path);
    await mouseButton("forward");
    await sleep(400);
    check("forward: past the user's own browsing, stays", /^\/artist\//.test((await state()).path) && (await panelOpen()), (await state()).path);
    await key("ArrowLeft", 1, "ArrowLeft", 37);
    check("back: Alt+Left returns to the album", await until(async () => /^\/album\//.test((await state()).path)), (await state()).path);
    await mouseButton("back");
    check("back: past the page's own history, Strata's back closes", await until(async () => !(await panelOpen())));
    const s = await state();
    check("back: the client stayed on the page Strata opened", /^\/album\//.test(s.path), s.path);
  },
  async played() {
    await openFromCanvas("Go to album");
    // The click reaches desktop_view.js (window, capture) and stops before
    // Spotify's own handlers: nothing plays.
    const ok = await spot.eval(`(() => {
      const btn = document.querySelector('[data-testid="album-page"] [data-testid="play-button"]');
      if (!btn) return false;
      document.addEventListener("click", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return true;
    })()`);
    check("played: a play button", ok);
    check("played: the panel closes", await until(async () => !(await panelOpen())));
  },
  async resize() {
    await openFromCanvas("Go to album");
    const t0 = tree();
    const [x, y, w, h] = t0.main;
    execFileSync("powershell", ["-NoProfile", "-File", `${D}/move.ps1`, "-X", String(x), "-Y", String(y), "-W", String(w + 200), "-H", String(h + 100)]);
    await sleep(800);
    const t1 = tree();
    console.log("  main", t0.main, "->", t1.main, "stage", await main.eval(`JSON.stringify(document.querySelector(".spotify-stage").getBoundingClientRect())`), "inner", await main.eval(`[innerWidth, innerHeight, devicePixelRatio]`));
    check("resize: the host grows with the window", t1.host[2] - t0.host[2] >= 190 && t1.host[3] - t0.host[3] >= 90, `${t0.host[2]}x${t0.host[3]} -> ${t1.host[2]}x${t1.host[3]}`);
    check("resize: the client fills the host's width", t1.client[2] === t1.host[2], `${t1.client[2]} vs ${t1.host[2]}`);
    execFileSync("powershell", ["-NoProfile", "-File", `${D}/move.ps1`, "-X", String(x), "-Y", String(y), "-W", String(w), "-H", String(h)]);
    await sleep(600);
    await closePanel();
  },
  async release() {
    await openFromCanvas("Go to album");
    await closePanel();
    check("release: embedded before", tree().embedded);
    const shown = await main.eval(`window.__TAURI_INTERNALS__.invoke("show_spotify_window").then((r) => JSON.stringify(r), (e) => "ERR " + e)`);
    await sleep(800);
    check("release: the client leaves Strata's window", !tree().embedded, shown);
    check("release: crop off", !(await embedOn()));
    const hidden = await main.eval(`window.__TAURI_INTERNALS__.invoke("hide_spotify_window").then((r) => JSON.stringify(r), (e) => "ERR " + e)`);
    await sleep(500);
    check("release: hidden again", /"shown":false/.test(hidden), hidden);
    check("release: re-embeds on the next open", await openFromCanvas("Go to album"));
    check("release: embedded again", tree().embedded);
    check("release: crop back on", await embedOn());
    await closePanel();
  },
  async takeback() {
    await openFromCanvas("Go to album");
    await closePanel();
    await main.eval(`window.__TAURI_INTERNALS__.invoke("show_spotify_window")`);
    // Past the preload that follows a closed panel (2.5 s), and a hover warm.
    await main.eval(`document.querySelector('button[title="Open artist page"]').dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }))`);
    await sleep(4500);
    check("takeback: a preload or warm leaves the shown client alone", !tree().embedded && !(await embedOn()));
    const w1 = await main.eval(`window.__TAURI_INTERNALS__.invoke("get_spotify_window").then(JSON.stringify)`);
    check("takeback: the toggle reads on", /"shown":true/.test(w1), w1);
    check("takeback: opening a page takes the client back", await openFromCanvas("Go to album"));
    check("takeback: embedded", tree().embedded);
    const w2 = await main.eval(`window.__TAURI_INTERNALS__.invoke("get_spotify_window").then(JSON.stringify)`);
    check("takeback: the toggle reads off", /"shown":false/.test(w2), w2);
    await closePanel();
  },
  async summon() {
    await openFromCanvas("Go to album");
    await closePanel();
    await sleep(3000); // past the preload that follows a closed panel
    check("summon: embedded before", tree().embedded);
    const { spawn } = await import("node:child_process");
    spawn(`${process.env.APPDATA}\\Spotify\\Spotify.exe`, [], { detached: true, stdio: "ignore" }).unref();
    check("summon: launching Spotify hands its window back", await until(async () => !tree().embedded, 6000));
    const w = await main.eval(`window.__TAURI_INTERNALS__.invoke("get_spotify_window").then(JSON.stringify)`);
    check("summon: and shows it", /"shown":true/.test(w), w);
    check("summon: crop off", !(await embedOn()));
    await sleep(3500);
    check("summon: no preload takes it back", !tree().embedded);
    await main.eval(`window.__TAURI_INTERNALS__.invoke("hide_spotify_window")`);
    check("summon: a page opened in Strata takes it back", await openFromCanvas("Go to album"));
    check("summon: embedded again", tree().embedded);
    await closePanel();
  },
  async searchspace() {
    await closePanel();
    const rect = await main.eval(`(() => { const w = innerWidth, h = innerHeight, i = Math.min(40, Math.max(16, 0.03 * Math.min(w, h))) + 4; return { x: Math.round(i), y: Math.round(i), width: Math.round(w - 2 * i), height: Math.round(h - 2 * i) }; })()`);
    const t = Date.now();
    await main.eval(`window.__TAURI_INTERNALS__.invoke("show_spotify_view", { page: { kind: "search", query: "daft punk" }, rect: ${JSON.stringify(rect)} })`);
    const shown = await until(async () => hostVisible(), 4000);
    const ms = Date.now() - t;
    check("search with a space: revealed well inside the 3 s wait", shown && ms < 1500, `${ms} ms`);
    check("search with a space: the query routed", decodeURIComponent((await state()).path) === "/search/daft punk", (await state()).path);
    await main.eval(`window.__TAURI_INTERNALS__.invoke("hide_spotify_view")`);
    await until(async () => !hostVisible(), 2000);
  },
};

for (const [name, run] of Object.entries(FLOWS)) {
  if (ONLY.length && !ONLY.includes(name)) continue;
  try {
    await run();
  } catch (e) {
    check(`${name}: threw`, false, String(e));
  }
  await sleep(500);
}
await closePanel();
const failed = results.filter((r) => !r.ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
main.close();
spot.close();
process.exit(failed.length ? 1 : 0);
