// The live review's library findings, on the fixed build: the "Spotify app"
// toggle after the library leaves the user's sidebar as it was (collapsed in
// the real window, nothing written); the page already under the library
// opens from it; Spotify's Expand isn't offered in the panel.
import { setup, sleep } from "./lib.mjs";
const h = await setup();
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== "" ? ": " + detail : ""}`);
};
const state = () => h.spot.eval(`window.__strataDesk.state()`);
const layout = () => h.spot.eval(`(() => { const o = {}; for (const k of Object.keys(localStorage)) if (/:(left-sidebar-[a-z-]+|ylx-(default|expanded)-state-nav-bar-width|panel-width)$/.test(k)) o[k.split(":")[1]] = localStorage.getItem(k); return JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]])); })()`);
const width = () => h.spot.eval(`document.getElementById("Desktop_LeftSidebar_Id").style.getPropertyValue("--left-sidebar-width")`);
const rowAt = (name) => h.spot.eval(`(() => { const row = [...document.querySelectorAll('#Desktop_LeftSidebar_Id [role="row"]')].find((x) => (x.innerText || "").includes(${JSON.stringify(name)})); if (!row) return null; const b = row.getBoundingClientRect(); return { x: Math.round(b.x + b.width / 3), y: Math.round(b.y + b.height / 2) }; })()`);
const click = async (p) => {
  await h.spot.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
  await h.spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...p, button: "left", buttons: 1, clickCount: 1 });
  await sleep(90);
  await h.spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p, button: "left", buttons: 0, clickCount: 1 });
};
async function openLibrary() {
  await h.closePanel();
  await h.main.eval(`document.querySelector('.top-right-bar button[aria-label="Library"]').click()`);
  await h.until(async () => h.host.visible() && (await state()).library, 4000);
  await sleep(400);
}
// the client connected (a page shown once) before anything else
await h.openCanvas("Go to album");
await h.until(async () => h.host.visible(), 4000);
await h.closePanel();
const before = await layout();
console.log("saved layout before:", before);

// 1. Expand isn't offered in the panel
await openLibrary();
check("expand: not in the panel", !(await h.spot.eval(`(() => { const b = document.querySelector('#Desktop_LeftSidebar_Id button[aria-label="Expand Your Library"]'); return !!b && b.checkVisibility(); })()`)));

// 2. the page already under the library opens from it
let p = await rowAt("My Playlist #7");
await click(p);
await h.until(async () => !(await state()).library, 3000);
await h.key("Escape", 0, "Escape", 27);
await h.until(async () => !(await h.panelOpen()), 3000);
await openLibrary();
const s0 = await state();
p = await rowAt("My Playlist #7");
await click(p);
await h.until(async () => !(await state()).library, 3000);
const s1 = await state();
check("same page: opens from the library", !s1.library && /^\/playlist\//.test(s1.path), `${JSON.stringify(s0)} -> ${JSON.stringify(s1)}`);
check("same page: at the library's own entry (Spotify adds none)", s1.index === s0.index, `${s0.index} -> ${s1.index}`);
await h.key("ArrowLeft", 1, "ArrowLeft", 37);
check("same page: back to the library", await h.until(async () => (await state()).library, 3000));
await h.closePanel();

// 3. the toggle after the library: the real window as the user left it
check("toggle: the sidebar open in memory while held", Number(await width()) >= 100, await width());
await h.main.eval(`window.__TAURI_INTERNALS__.invoke("show_spotify_window")`);
await sleep(1500);
check("toggle: collapsed in the real window", Number(await width()) < 100, await width());
const after = await layout();
check("toggle: the saved layout unchanged", after === before, after);
await h.shot("libfix-toggle");
await h.main.eval(`window.__TAURI_INTERNALS__.invoke("hide_spotify_window")`);
await sleep(800);
check("toggle: unchanged after hiding", (await layout()) === before, await layout());
// the next page show takes the client back and works
await h.openCanvas("Go to album");
check("toggle: the next page shows", await h.until(async () => h.host.visible() && /^\/album\//.test((await state()).path), 5000));
await h.closePanel();
check("toggle: still unchanged", (await layout()) === before, await layout());

const failed = results.filter((r) => !r).length;
console.log(`${results.length - failed}/${results.length} passed`);
h.done();
process.exit(failed ? 1 : 0);
