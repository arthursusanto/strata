// A double-click on a library row: the first click opens the item, the
// second is dropped (Strata's guard) before it reaches anything. Real input
// past the guard is recorded and stopped here at the document, so nothing
// in Spotify can act on it (no playback whatever happens).
import { setup, sleep } from "./lib.mjs";
const h = await setup();
const state = () => h.spot.eval(`window.__strataDesk.state()`);
await h.closePanel();
await h.main.eval(`document.querySelector('.top-right-bar button[aria-label="Library"]').click()`);
await h.until(async () => h.host.visible() && (await state()).library, 4000);
await sleep(400);
const s0 = await state();
await h.spot.eval(`(() => {
  window.__past = [];
  window.__stopper = (e) => { if (!e.isTrusted) return; window.__past.push(e.type + "#" + e.detail); e.stopImmediatePropagation(); e.preventDefault(); };
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"]) document.addEventListener(t, window.__stopper, true);
  return 1;
})()`);
const p = await h.spot.eval(`(() => { const row = [...document.querySelectorAll('#Desktop_LeftSidebar_Id [role="row"]')].find((x) => (x.innerText || "").includes("Graduation")); const b = row.getBoundingClientRect(); return { x: Math.round(b.x + b.width / 3), y: Math.round(b.y + b.height / 2) }; })()`);
await h.spot.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
await h.spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...p, button: "left", buttons: 1, clickCount: 1 });
await sleep(70);
await h.spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p, button: "left", buttons: 0, clickCount: 1 });
const afterFirst = (await h.spot.eval("window.__past.slice()")).length;
await sleep(90);
await h.spot.send("Input.dispatchMouseEvent", { type: "mousePressed", ...p, button: "left", buttons: 1, clickCount: 2 });
await sleep(70);
await h.spot.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...p, button: "left", buttons: 0, clickCount: 2 });
await sleep(900);
const past = await h.spot.eval("window.__past");
const s1 = await state();
const second = past.slice(afterFirst);
console.log("first click's events past the guard:", past.slice(0, afterFirst).join(" "));
console.log("second click's events past the guard:", second.join(" ") || "(none)");
console.log("state", JSON.stringify(s0), "->", JSON.stringify(s1));
const ok = second.length === 0 && /^\/album\//.test(s1.path) && !s1.library && s1.index === s0.index + 1 && (await h.panelOpen());
console.log(ok ? "PASS double-click opens the item, its second click dropped" : "FAIL");
// the recorder off again: it stops all real input
await h.spot.eval(`(() => { for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"]) document.removeEventListener(t, window.__stopper, true); return 1; })()`);
await h.closePanel();
h.done();
process.exit(ok ? 0 : 1);
