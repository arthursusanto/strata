// Shared helpers for adversarial runs: Strata's main webview, the client
// page, a live watcher of the host window, and page snapshots.
import { spawn, execFileSync } from "node:child_process";
import { xpui } from "./cdp.mjs";
import { readFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const D = fileURLToPath(new URL(".", import.meta.url)).replace(/[\\/]+$/, "");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const PORT = Number(readFileSync(`${D}/port.txt`, "utf8").trim());
mkdirSync(`${D}/adv`, { recursive: true });

export async function mainPage() {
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
    send(method, params = {}) {
      const n = ++id;
      return new Promise((r) => (pending.set(n, r), ws.send(JSON.stringify({ id: n, method, params }))));
    },
    close: () => ws.close(),
  };
}

/** Host watcher: a PowerShell loop printing every change. */
export function watchHost() {
  const p = spawn("powershell", ["-NoProfile", "-File", `${D}/hostwatch.ps1`], { stdio: ["ignore", "pipe", "inherit"] });
  const w = { log: [], last: null, proc: p };
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const [ms, ...rest] = line.split(" ");
      const e = { t: Number(ms), s: rest.join(" ") };
      w.log.push(e);
      w.last = e;
    }
  });
  w.visible = () => /vis=1/.test(w.last?.s ?? "");
  w.ready = async () => { for (let i = 0; i < 400 && !w.last; i++) await sleep(25); };
  w.stop = () => p.kill();
  w.since = (t) => w.log.filter((e) => e.t >= t);
  return w;
}

export async function setup() {
  const main = await mainPage();
  const spot = await xpui(PORT);
  const host = watchHost();
  await host.ready();
  await main.eval(`(async () => {
    if (window.__advHooked) return true;
    window.__adv = [];
    const I = window.__TAURI_INTERNALS__;
    for (const ev of ["spotify-view://shown", "spotify-view://close", "spotify-view://back", "spotify-view://forward", "spotify-view://played", "spotify-view://search", "spotify-view://query"]) {
      const id = I.transformCallback((e) => window.__adv.push([Date.now(), ev, JSON.stringify(e.payload ?? null)]));
      await I.invoke("plugin:event|listen", { event: ev, target: { kind: "Any" }, handler: id });
    }
    window.__advHooked = true;
    return true;
  })()`);
  const h = {
    main, spot, host,
    panelOpen: () => main.eval(`!!document.querySelector(".spotify-panel")`),
    panelLabel: () => main.eval(`document.querySelector(".spotify-panel")?.getAttribute("aria-label") ?? null`),
    state: () => spot.eval(`window.__strataDesk.state()`),
    events: () => main.eval(`window.__adv.splice(0)`),
    async until(fn, ms = 4000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await fn()) return true; await sleep(30); }
      return false;
    },
    /** What the client page shows right now. */
    snap: () => spot.eval(`(() => {
      const m = document.querySelector(".st-main") || document.querySelector(".main-view-container");
      const page = m && m.querySelector('[data-testid$="-page"]');
      const h1 = m && (m.querySelector("h1") || m.querySelector(".encore-text-headline-large"));
      const row = m && m.querySelector('[data-testid="tracklist-row"] a[href*="/track/"]');
      return { path: window.__strataDesk?.state().path, page: page && page.getAttribute("data-testid"), h1: h1 && h1.textContent.slice(0, 60), row: row && row.textContent.slice(0, 40), embed: document.documentElement.classList.contains("st-embed"), find: !!document.getElementById("st-find"), q: document.getElementById("st-find-input")?.value ?? null };
    })()`),
    /** Record what is on screen when each ready() resolves (the reveal). */
    armReveal: () => spot.eval(`(() => {
      const d = window.__strataDesk;
      if (!d.__advOpen) {
        d.__advOpen = d.open; d.__advReady = d.ready;
        window.__advReveals = [];
        d.open = function (p, r) { window.__advLastOpen = p; return d.__advOpen(p, r); };
        d.ready = function (ms) {
          const target = window.__advLastOpen;
          return d.__advReady(ms).then((r) => {
            const m = document.querySelector(".st-main");
            const page = m && m.querySelector('[data-testid$="-page"]');
            const h1 = m && (m.querySelector("h1") || m.querySelector(".encore-text-headline-large"));
            const row = m && m.querySelector('[data-testid="tracklist-row"] a[href*="/track/"]');
            window.__advReveals.push({ at: Date.now(), target, r, path: d.state().path, page: page && page.getAttribute("data-testid"), h1: h1 && h1.textContent.slice(0, 50), row: row && row.textContent.slice(0, 40) });
            return r;
          });
        };
      }
      return true;
    })()`),
    reveals: () => spot.eval(`(window.__advReveals || []).splice(0)`),
    tree: () => execFileSync("powershell", ["-NoProfile", "-File", `${D}/children.ps1`]).toString(),
    shot: (name) => execFileSync("powershell", ["-NoProfile", "-File", `${D}/../window-shot.ps1`, "-Out", `${D}/adv/${name}.png`]).toString().trim(),
    async key(k, mods = 0, code, vk) {
      for (const type of ["rawKeyDown", "keyUp"]) await spot.send("Input.dispatchKeyEvent", { type, key: k, code: code ?? k, modifiers: mods, windowsVirtualKeyCode: vk ?? 0 });
    },
    async clickSel(sel, button = "left") {
      const r = await spot.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({block: "center"}); const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
      if (!r) return false;
      await spot.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...r });
      await spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...r, button, buttons: button === "left" ? 1 : 2, clickCount: 1 });
      await spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...r, button, buttons: 0, clickCount: 1 });
      return r;
    },
    async closePanel() {
      if (!(await h.panelOpen())) return;
      await spot.eval(`document.getElementById("st-close")?.click()`).catch(() => {});
      await h.until(async () => !(await h.panelOpen()));
      await sleep(300);
    },
    openCanvas: (title) => main.eval(`document.querySelector('button[title="${title}"]').click()`),
    done() { host.stop(); main.close(); spot.close(); },
  };
  return h;
}
