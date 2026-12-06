import { xpui } from "./cdp.mjs";
import { readFileSync } from "node:fs";
const s = await xpui(Number(readFileSync(new URL("port.txt", import.meta.url), "utf8")));
console.log(JSON.stringify(await s.eval(`(() => { const out = {}; for (const k of Object.keys(localStorage)) if (/ylx|sidebar|library|nav-bar/i.test(k)) out[k] = String(localStorage.getItem(k)).slice(0, 80); return out; })()`), null, 1));
s.close();
