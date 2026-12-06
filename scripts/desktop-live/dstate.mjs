import { xpui } from "./cdp.mjs";
const s = await xpui(Number(process.argv[2]));
console.log(JSON.stringify(await s.eval(`(() => { const d = window.__strataDesk; const m = document.querySelector(".st-main") || document.querySelector(".main-view-container"); return { desk: !!d, state: d && d.state(), vis: document.visibilityState, inner: [innerWidth, innerHeight], embed: document.documentElement.classList.contains("st-embed"), main: m && m.getBoundingClientRect().toJSON(), rows: document.querySelectorAll('[data-testid="tracklist-row"]').length, title: document.title }; })()`)));
s.close();
