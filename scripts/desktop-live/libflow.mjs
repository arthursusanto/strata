// The library panel with real input in the client: a click opens one page
// (one history step), back returns to the library, a press that drags stays
// on the library, a right-click opens Spotify's menu without navigating,
// Escape closes. And search typing: real keystrokes into the panel's box,
// last key to results on screen.
import { setup, sleep } from "./lib.mjs";
const h = await setup();
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== "" ? ": " + detail : ""}`);
};
const state = () => h.spot.eval(`window.__strataDesk.state()`);
const rowAt = (name) => h.spot.eval(`(() => { const row = [...document.querySelectorAll('#Desktop_LeftSidebar_Id [role="row"]')].find((x) => (x.innerText || "").includes(${JSON.stringify(name)})); if (!row) return null; const b = row.getBoundingClientRect(); return { x: Math.round(b.x + b.width / 3), y: Math.round(b.y + b.height / 2) }; })()`);
const mouse = (type, p, extra = {}) => h.spot.send("Input.dispatchMouseEvent", { type, ...p, button: "left", buttons: type === "mousePressed" || type === "mouseMoved" ? (extra.down ? 1 : 0) : 0, clickCount: 1, ...extra });
async function openLibrary() {
  await h.closePanel();
  await h.main.eval(`document.querySelector('.top-right-bar button[aria-label="Library"]').click()`);
  await h.until(async () => h.host.visible() && (await state()).library, 4000);
  await sleep(500);
}

// 1. a click opens one page; back returns to the library
await openLibrary();
const s0 = await state();
check("library: open on the library", s0.library === true, JSON.stringify(s0));
let p = await rowAt("My Playlist #7");
await mouse("mouseMoved", p);
await mouse("mousePressed", p, { down: true });
await sleep(90);
await mouse("mouseReleased", p);
await h.until(async () => /^\/playlist\//.test((await state()).path) && !(await state()).library, 3000);
const s1 = await state();
check("click: the playlist shows", /^\/playlist\//.test(s1.path) && !s1.library, JSON.stringify(s1));
check("click: one history step", s1.index === s0.index + 1, `${s0.index} -> ${s1.index}`);
await h.key("ArrowLeft", 1, "ArrowLeft", 37);
await h.until(async () => (await state()).library, 3000);
check("back: the library again", (await state()).library === true, JSON.stringify(await state()));
await h.shot("libflow-back");

// 2. a press that drags stays on the library
p = await rowAt("Graduation");
await mouse("mouseMoved", p);
await mouse("mousePressed", p, { down: true });
await sleep(60);
for (let i = 1; i <= 6; i++) await mouse("mouseMoved", { x: p.x + i * 5, y: p.y + i * 3 }, { down: true });
await sleep(200);
await mouse("mouseReleased", { x: p.x + 30, y: p.y + 18 });
await sleep(600);
const s2 = await state();
check("drag: still on the library", s2.library === true && s2.index === s0.index, JSON.stringify(s2));
await h.shot("libflow-drag");

// 3. a right-click opens Spotify's menu, no navigation
p = await rowAt("Graduation");
await h.spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...p, button: "right", buttons: 2, clickCount: 1 });
await h.spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p, button: "right", buttons: 0, clickCount: 1 });
await sleep(600);
const menu = await h.spot.eval(`[...document.querySelectorAll('[role="menu"]')].filter((m) => m.checkVisibility()).length`);
const s3 = await state();
check("right-click: a menu, still the library", menu > 0 && s3.library, `menus ${menu} ${JSON.stringify(s3)}`);
await h.key("Escape", 0, "Escape", 27);
await sleep(400);
check("escape: closes the menu first", (await h.panelOpen()) && (await h.spot.eval(`[...document.querySelectorAll('[role="menu"]')].filter((m) => m.checkVisibility()).length`)) === 0);
await h.key("Escape", 0, "Escape", 27);
check("escape: then the panel", await h.until(async () => !(await h.panelOpen()), 3000));

// 4. typing in the search box: last key to results on screen
for (const q of ["moonlight sonata", "city pop classics", "gym motivation"]) {
  await h.closePanel();
  await h.main.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
  await h.until(async () => h.host.visible(), 3000);
  await sleep(500);
  await h.spot.eval(`document.getElementById("st-find-input").focus()`);
  const before = await h.spot.eval(`[...document.querySelectorAll('.main-view-container [data-testid="title"]')].slice(0, 3).map((t) => t.textContent).join("|")`);
  let last = 0;
  for (const ch of q) {
    await h.spot.send("Input.insertText", { text: ch });
    last = Date.now();
    await sleep(110);
  }
  const shown = await h.spot.eval(`new Promise((done) => {
    const q = ${JSON.stringify(q)};
    const t0 = performance.now();
    const tick = () => {
      const m = document.querySelector(".main-view-container");
      const loading = !!m.querySelector('[data-testid="loading-page"]');
      const top = [...m.querySelectorAll('[data-testid="title"]')].slice(0, 3).map((t) => t.textContent).join("|");
      const routed = decodeURIComponent(window.__strataDesk.state().path) === "/search/" + q;
      if (routed && !loading && top && top !== ${JSON.stringify(before)}) return done(Date.now());
      if (performance.now() - t0 > 4000) return done(null);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })`);
  // `last` is when the last key was sent; the box routes on its next frame
  check(`typing "${q}": results after the last key`, !!shown, shown ? `${shown - last} ms (Spotify's search service)` : "timeout");
}
await h.closePanel();
const failed = results.filter((r) => !r).length;
console.log(`${results.length - failed}/${results.length} passed`);
h.done();
process.exit(failed ? 1 : 0);
