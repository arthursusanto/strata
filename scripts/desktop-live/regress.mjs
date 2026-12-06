// Regression checks for the live verifier's findings, on the current build.
import { setup, sleep } from "./lib.mjs";
const h = await setup();
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail !== "" ? ": " + detail : ""}`);
};
const dialogs = () => h.spot.eval(`[...document.querySelectorAll("dialog")].filter((d) => d.open).map((d) => "vis=" + d.checkVisibility() + " hidden=" + d.classList.contains("st-hide")).join(" | ")`);
const menus = () => h.spot.eval(`[...document.querySelectorAll('[role="menu"]')].filter((m) => m.checkVisibility()).length`);
const state = () => h.spot.eval(`window.__strataDesk.state()`);

// 1. Credits dialog: shown, Escape closes it before the panel, page responds.
await h.closePanel();
await h.openCanvas("Go to album");
await h.until(async () => h.host.visible(), 4000);
await sleep(500);
await h.clickSel('[data-testid="tracklist-row"] [data-testid="more-button"]');
await sleep(400);
await h.spot.eval(`(() => { const b = [...document.querySelectorAll('#context-menu [role="menuitem"], #context-menu button')].find((x) => /View credits/.test(x.textContent)); b && b.setAttribute("data-adv", "credits"); return !!b; })()`);
await h.clickSel('[data-adv="credits"]');
await sleep(1200);
const d1 = await dialogs();
check("credits: the dialog is shown", /vis=true hidden=false/.test(d1), d1);
await h.shot("regress-credits");
await h.key("Escape", 0, "Escape", 27);
await sleep(600);
check("credits: Escape closes the dialog", (await dialogs()) === "", await dialogs());
check("credits: and leaves the panel open", await h.panelOpen());
const hit = await h.spot.eval(`(() => { const r = document.querySelector('[data-testid="album-page"] a[href^="/artist/"]').getBoundingClientRect(); const el = document.elementFromPoint(r.x + 5, r.y + r.height / 2); return el && el.tagName; })()`);
check("credits: the page responds again", hit && hit !== "HTML", hit);

// 2. A menu open when the panel closes is closed with it.
await h.clickSel('[data-testid="action-bar-row"] [data-testid="more-button"]');
await sleep(500);
check("menu: the action bar's menu is open", (await menus()) > 0);
await h.closePanel();
await sleep(600);
check("menu: closed with the panel", (await menus()) === 0, await menus());
await h.openCanvas("Go to album");
await h.until(async () => h.host.visible(), 4000);
await sleep(400);
check("menu: not there on reopening", (await menus()) === 0);

// 3. A row's play control carries the row's track.
const payload = await h.spot.eval(`new Promise((resolve) => {
  const orig = window.__strataSignal;
  window.__strataSignal = (j) => { const v = JSON.parse(j); if (v.kind === "played") { window.__strataSignal = orig; resolve(v); } else orig(j); };
  const btn = document.querySelector('[data-testid="tracklist-row"] [role="gridcell"][aria-colindex="1"] button');
  document.addEventListener("click", (e) => e.stopImmediatePropagation(), { capture: true, once: true });
  btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  setTimeout(() => resolve(null), 1500);
})`);
check("played: a row sends its track", payload && payload.row === true && /^spotify:track:[A-Za-z0-9]+$/.test(payload.uri || ""), JSON.stringify(payload));
await h.closePanel();

// 4. Reload with the panel open: back on the page Strata shows.
await h.openCanvas("Go to album");
await h.until(async () => h.host.visible(), 4000);
const before = (await state()).path;
await h.spot.send("Page.reload", {});
let after = null;
await h.until(async () => {
  try {
    after = (await state()).path;
    return after === before;
  } catch {
    return false;
  }
}, 8000);
check("reload: the panel's page comes back", after === before, `${before} -> ${after}`);
check("reload: cropped", await h.until(() => h.spot.eval(`document.documentElement.classList.contains("st-embed") && !!document.getElementById("st-close")`).catch(() => false), 3000));
await h.closePanel();

// 5. A search with a bare "%": the box keeps the text.
await h.main.eval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }))`);
await h.until(() => h.panelOpen(), 3000);
await sleep(800);
await h.spot.eval(`document.getElementById("st-find-input").focus()`);
await h.spot.send("Input.insertText", { text: "100%" });
await sleep(900);
await h.key("ArrowLeft", 1, "ArrowLeft", 37);
await sleep(800);
await h.key("ArrowRight", 1, "ArrowRight", 39);
await sleep(1500);
const box = await h.spot.eval(`document.getElementById("st-find-input")?.value ?? null`);
check("percent: the box keeps 100%", box === "100%", JSON.stringify(box));
await h.closePanel();

const failed = results.filter((r) => !r).length;
console.log(`${results.length - failed}/${results.length} passed`);
h.done();
process.exit(failed ? 1 : 0);
