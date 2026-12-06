// Run: node scripts/probe-spotify-view.mjs [--headed]
//
// Probes the Spotify page view's injected script (src-tauri/src/spotify_view.js)
// against the REAL open.spotify.com — logged out, in Playwright's Chromium, at
// a viewport the size of the panel's child webview. Spotify's markup is the
// thing under test, so this needs the network and can break when Spotify
// ships; it is a probe to run after touching the script, not a CI gate.
//
// The script is injected with addInitScript (WebView2's
// AddScriptToExecuteOnDocumentCreated equivalent). Signals to strata.invalid
// are recorded and answered 204, which leaves the page where it is — the same
// outcome as the denied navigation in WebView2. The Rust half (parse_signal,
// page_url, plan_navigation) has its own unit tests; this checks what the page
// sends and how it behaves.
//
// Not covered: Liked Songs' own page (needs a login — signed out it
// redirects, which is covered), anything logged-in-only (an artist's play
// counts, Pause states, a playlist's "Recommended"; an album's play counts
// come with its data signed out too, so its Plays column is covered), and
// WebView2 itself: the mouse's back/forward buttons are dispatched over CDP,
// so what is checked is Chromium's handling of them, which WebView2 builds
// on; Alt+←/→ are a browser accelerator Playwright's Chromium doesn't have,
// so for those only the routing is checked. A hidden view's preload is
// checked with animation frames held back and freezing done over CDP; the
// real hide and TrySuspend are WebView2's.
//
// Screenshots: $STRATA_PROBE_OUT, else <tmp>/strata-probe-spotify-view.

import { readFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { chromium } from "playwright";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const script = await readFile(resolve(root, "src-tauri/src/spotify_view.js"), "utf8");
const out = resolve(process.env.STRATA_PROBE_OUT ?? `${tmpdir()}/strata-probe-spotify-view`);
await mkdir(out, { recursive: true });

const ALBUM = "2noRn2Aes5aoNVsU6iWThc"; // Daft Punk — Discovery
const PLAYLIST = "37i9dQZF1DXcBWIGoYBM5M"; // Today's Top Hits
const ARTIST = "4tZwfgrHOc3mvqYlEYSvVi"; // Daft Punk
const RELINKED_ALBUM = "2UJcKiJxNryhL050F5Z1Fk"; // Nirvana — Nevermind (Remastered): rows link relinked tracks
const RELINKED_ARTIST = "6olE6TJLqED3rqDCT0FyPh"; // Nirvana
const HIDDEN_ALBUM = "4eLPsYPBmXABThSJ821sqY"; // Kendrick Lamar — DAMN.
const HIDDEN_ARTIST = "2YZyLoL8N0Wb9xBt1NhZWg"; // Kendrick Lamar
/** spotify_view.rs PAGE_PROBE: the live web player's path (stopping any
 *  preload first), or null. */
const PAGE_PROBE =
  '(()=>{if(location.host!=="open.spotify.com"||typeof window.__strataNavigate!=="function")return null;if(typeof window.__strataStopPreload==="function")window.__strataStopPreload();return location.pathname;})()';
const SPOTIFY = "https://open.spotify.com";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

const browser = await chromium.launch({ headless: !process.argv.includes("--headed") });
const context = await browser.newContext({
  viewport: { width: 1000, height: 690 },
  locale: "en-US",
  reducedMotion: "reduce",
  // Headless Chromium's default UA names itself; Spotify may serve that differently.
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
});
// A hidden WebView2 runs no animation frames: `__hide(true)` holds every rAF
// callback until `__hide(false)`, so the preload checks below can show the
// script never waits on one. (Headless Chromium never hides a page itself.)
await context.addInitScript(`(() => {
  const raf = window.requestAnimationFrame.bind(window);
  const held = [];
  let hidden = false;
  window.__hide = (on) => { hidden = on; if (!on) for (const cb of held.splice(0)) raf(cb); };
  window.requestAnimationFrame = (cb) => { if (hidden) { held.push(cb); return 0; } return raf(cb); };
})();`);
await context.addInitScript(script);
const signals = [];
await context.route("https://strata.invalid/**", (route) => {
  signals.push(route.request().url());
  return route.fulfill({ status: 204 });
});
const page = await context.newPage();
page.setDefaultTimeout(15000);
// Spotify's own bundle throws now and then; each error is tagged with the
// last check before it, and with its stack so ours can be told apart.
const pageErrors = [];
page.on("pageerror", (e) =>
  pageErrors.push({ after: results.at(-1)?.name ?? "start", message: e.message, stack: e.stack ?? "" }));

const enc = encodeURIComponent;
const sig = (path) => `https://strata.invalid/${path}`;
const ctxSig = (uri, track) => sig(`play?context=${enc(uri)}` + (track ? `&track=${enc(track)}` : ""));
const trackSig = (uri) => sig(`play?track=${enc(uri)}`);

// The eval spotify_view.rs sends (in_page_script), and the script's own
// bounded back (the mouse's back button and Alt+← drive it in-page).
const depth = () => page.evaluate('typeof window.__strataDepth==="function"?window.__strataDepth():0');
const strataBack = () => page.evaluate("window.__strataBack&&window.__strataBack();");
const nav = (path, replace) =>
  page.evaluate(
    `(window.__strataNavigate||function(){location.assign(${JSON.stringify(SPOTIFY + path)})})(${JSON.stringify(path)},${replace});`,
  );

/** The mouse's back/forward button, pressed and released over the page. */
const cdp = await context.newCDPSession(page);
async function mouseButton(button) {
  for (const type of ["mousePressed", "mouseReleased"]) {
    await cdp.send("Input.dispatchMouseEvent", {
      type, x: 500, y: 300, button, clickCount: 1,
      buttons: type === "mousePressed" ? (button === "back" ? 8 : 16) : 0,
    });
  }
}
const path = () => page.evaluate(() => location.pathname);
/** Wait for the page's path to match, then let the route settle. */
async function atPath(re) {
  await page.waitForFunction((src) => new RegExp(src).test(location.pathname), re.source);
  await page.waitForTimeout(600);
}
/** Scroll `locator` to the middle of the view — clear of the cookie banner
 *  along the bottom edge. */
async function centered(locator) {
  await locator.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  return locator;
}

/** Run `act`, then wait for exactly the signals expected (none = `[]`). */
async function expectSignals(name, act, expected) {
  const from = signals.length;
  await act();
  const deadline = Date.now() + (expected.length ? 3000 : 1200);
  while (Date.now() < deadline && signals.length - from < Math.max(expected.length, 1)) {
    await page.waitForTimeout(50);
  }
  // With signals, let their (204'd) navigations settle first: an identical
  // one fired while the last is still in flight is folded into it by
  // Chromium, and never reaches the route. (WebView2 cancels each one
  // synchronously instead.)
  await page.waitForTimeout(300);
  const got = signals.slice(from);
  // A double-click's clicks may repeat one request; the backend folds those.
  const distinct = got.filter((s, i) => i === 0 || s !== got[i - 1]);
  const ok = JSON.stringify(distinct) === JSON.stringify(expected);
  check(name, ok, ok ? (got[0] ?? "no signal") : `expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
  return got;
}

/** The page never tried to play by itself: logged out, any attempt opens
 *  Spotify's "Start listening with a free account" dialog (dialog-root). */
const playAttempts = () => page.locator('[data-testid="dialog-root"]').count();

async function settled() {
  await page.waitForFunction(
    () => document.documentElement.classList.contains("st-crop") &&
      !document.documentElement.classList.contains("st-boot") &&
      document.querySelector(".st-main"),
  );
}

async function open(path, name) {
  await page.goto(SPOTIFY + path, { waitUntil: "domcontentloaded" });
  await settled();
  await page.waitForTimeout(2500); // let lazy shelves render
  await shot(name);
}

async function shot(name) {
  await page.screenshot({ path: resolve(out, `${name}.png`) });
}

async function cropChecks(name) {
  const visible = await page.evaluate(() => {
    const vis = (sel) => [...document.querySelectorAll(sel)].some((el) => el.checkVisibility());
    return {
      nav: vis('[data-testid="global-nav-bar"]'),
      nowPlaying: vis('[data-testid="now-playing-bar"]'),
      sidebar: vis('[data-testid="left-sidebar-footer"]') || vis('nav[aria-label="Main"]') || vis("#Desktop_LeftSidebar_Id"),
      main: (() => {
        const r = document.querySelector(".st-main")?.getBoundingClientRect();
        return r ? [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] : null;
      })(),
      bar: (() => {
        const r = document.getElementById("st-signin")?.getBoundingClientRect();
        return r ? Math.round(r.bottom) : 0;
      })(),
      find: (() => {
        const r = document.getElementById("st-find")?.getBoundingClientRect();
        return r ? Math.round(r.bottom) : 0;
      })(),
    };
  });
  check(`${name}: crop hides nav bar, sidebar and now-playing bar`,
    !visible.nav && !visible.nowPlaying && !visible.sidebar, JSON.stringify(visible));
  // Signed out, the page starts below the sign-in bar instead of under it;
  // on the search page, below the search box's band too.
  const top = visible.find || visible.bar;
  check(`${name}: main view fills the viewport${top ? " below our bars" : ""}`,
    visible.main && visible.main[0] === 0 && visible.main[1] === top && visible.main[2] === 1000 &&
      visible.main[3] === 690 - top,
    JSON.stringify({ main: visible.main, barBottom: visible.bar, findBottom: visible.find }));
  await closeChecks(name);
}

/** The panel's close button: rendered at the top right, in Strata's glass,
 *  and over nothing of Spotify's that can be seen and clicked or read — at
 *  the top of the page, and with a tracklist row scrolled under it and
 *  hovered (a row's "More options" button only shows on hover, at its right
 *  end). Text is judged by its glyphs, not its element's box: a heading's box
 *  can span the page while its words sit at the left. */
async function closeChecks(name) {
  const sample = () => page.evaluate(() => {
    const btn = document.getElementById("st-close");
    if (!btn) return null;
    const b = btn.getBoundingClientRect();
    const style = getComputedStyle(btn);
    const seen = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    btn.style.visibility = "hidden";
    const under = new Set();
    // Controls, not the focusable containers around them (a tracklist grid
    // is tabindex=0 and named after the album).
    const INTERACTIVE = 'a, button, input, [role="button"], [role="link"], [role="slider"], [role="tab"], [role="checkbox"], [role="menuitem"]';
    for (let fx = 0.1; fx < 1; fx += 0.2) {
      for (let fy = 0.1; fy < 1; fy += 0.2) {
        const hit = document.elementFromPoint(b.left + b.width * fx, b.top + b.height * fy)?.closest(INTERACTIVE);
        if (hit && seen(hit)) under.add(hit.getAttribute("aria-label") || hit.getAttribute("data-testid") || hit.tagName);
      }
    }
    btn.style.visibility = "";
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (!n.textContent.trim() || !parent || parent.closest("#st-close, #st-find, #st-signin, #st-toast") || !seen(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      for (const r of range.getClientRects()) {
        if (r.right > b.left && r.left < b.right && r.bottom > b.top && r.top < b.bottom) under.add(`text:${n.textContent.trim().slice(0, 20)}`);
      }
    }
    return {
      rect: [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)],
      right: Math.round(innerWidth - b.right),
      glass: style.backdropFilter,
      round: style.borderRadius,
      under: [...under],
    };
  });
  const top = await sample();
  check(`${name}: close button at the top right, 28px glass disc`,
    top && top.rect[2] === 28 && top.rect[3] === 28 && top.right === 8 && /blur/.test(top.glass) && top.round === "50%",
    JSON.stringify(top));
  check(`${name}: close button covers nothing of Spotify's (top)`, top && top.under.length === 0, JSON.stringify(top?.under));
  // A row under the button, hovered.
  const row = await page.evaluate(() => {
    const b = document.getElementById("st-close")?.getBoundingClientRect();
    const rows = [...document.querySelectorAll('.st-main [data-testid="tracklist-row"]')];
    const scroller = [...document.querySelectorAll(".st-main *")].find((el) => el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    const target = rows[Math.min(6, rows.length - 1)];
    if (!b || !target || !scroller) return null;
    const r = target.getBoundingClientRect();
    scroller.scrollTop += r.top + r.height / 2 - (b.top + b.bottom) / 2;
    const after = target.getBoundingClientRect();
    return { x: after.left + after.width * 0.4, y: after.top + after.height / 2 };
  });
  if (row) {
    await page.mouse.move(row.x, row.y);
    await page.waitForTimeout(500);
    const hovered = await sample();
    check(`${name}: close button covers nothing of a hovered row beneath it`, hovered && hovered.under.length === 0, JSON.stringify(hovered?.under));
    await page.mouse.move(5, 300);
  } else {
    check(`${name}: close button over a hovered row (no tracklist on this page)`, true, "skipped");
  }
  await page.evaluate(() => {
    const scroller = [...document.querySelectorAll(".st-main *")].find((el) => el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForTimeout(300);
}

/** The search page's box (injected): its value, whether it has the
 *  keyboard, and where it sits beside the close button. */
function boxState() {
  return page.evaluate(() => {
    const input = document.getElementById("st-find-input");
    const b = input?.closest(".st-find__box")?.getBoundingClientRect();
    const close = document.getElementById("st-close")?.getBoundingClientRect();
    return input && {
      value: input.value,
      focused: document.activeElement === input,
      box: b && [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)],
      close: close && [Math.round(close.left), Math.round(close.top), Math.round(close.bottom)],
    };
  });
}

/** Double-click a row on a bare spot. A row's links (title, artist, a
 *  playlist's album column) navigate on the first click — as in Spotify —
 *  so a double-click there is a navigation, not a play. */
async function dblclickRow(row) {
  const point = await bareSpot(row);
  await page.mouse.dblclick(point.x, point.y);
}

/** A single click on a bare spot of a row puts the keyboard on the row —
 *  which, in Spotify's grid, means on the row's play button. */
async function focusRow(row) {
  const point = await bareSpot(row);
  await page.mouse.click(point.x, point.y);
}

async function bareSpot(row) {
  await centered(row);
  const point = await row.evaluate((r) => {
    const b = r.getBoundingClientRect();
    const y = b.top + b.height / 2;
    for (let x = b.left + b.width * 0.3; x < b.right - 8; x += 6) {
      const el = document.elementFromPoint(x, y);
      if (el && r.contains(el) && !el.closest("a, button")) return { x, y };
    }
    return null;
  });
  if (!point) throw new Error("no bare spot on the row to click");
  return point;
}

const trackUri = (href) => {
  const m = /\/(track|episode)\/([A-Za-z0-9]+)/.exec(href ?? "");
  return m ? `spotify:${m[1]}:${m[2]}` : null;
};
const rowUris = (grid) =>
  grid.locator('[data-testid="tracklist-row"]').evaluateAll((rows) =>
    rows.map((r) => r.querySelector('a[href*="/track/"], a[href*="/episode/"]')?.getAttribute("href")));

try {
  // --- album ------------------------------------------------------------
  await open(`/album/${ALBUM}`, "album");
  await cropChecks("album");
  const albumGrid = page.locator('[data-testid="album-page"] [data-testid="track-list"]');
  const albumRows = albumGrid.locator('[data-testid="tracklist-row"]');
  const albumHrefs = (await rowUris(albumGrid)).map(trackUri);
  check("album: main tracklist rows found", albumHrefs.length >= 10 && albumHrefs.every(Boolean), `${albumHrefs.length} rows`);
  const albumUri = `spotify:album:${ALBUM}`;

  await expectSignals("album: row double-click → context + track",
    () => dblclickRow(albumRows.nth(1)), [ctxSig(albumUri, albumHrefs[1])]);
  await albumRows.nth(2).hover();
  const rowButton = albumRows.nth(2).locator('[role="gridcell"][aria-colindex="1"] button');
  check("album: row play button found by structure", (await rowButton.count()) === 1,
    await rowButton.getAttribute("aria-label").catch(() => "missing"));
  await expectSignals("album: row hover play button → context + track",
    () => rowButton.click(), [ctxSig(albumUri, albumHrefs[2])]);
  await expectSignals("album: row Enter → context + track",
    async () => { await albumRows.nth(3).click(); await page.keyboard.press("Enter"); },
    [ctxSig(albumUri, albumHrefs[3])]);
  await expectSignals("album: action-bar play → album context",
    () => page.locator('[data-testid="action-bar-row"] [data-testid="play-button"]').click(), [ctxSig(albumUri)]);
  await expectSignals("album: action-bar shuffle → album context, shuffled",
    () => page.locator('[data-testid="action-bar"] button[aria-label*="shuffle" i]').click(),
    [sig(`play?context=${enc(albumUri)}&shuffle=1`)]);
  await expectSignals("album: close button → close", () => page.locator("#st-close").click(), [sig("close")]);
  await expectSignals("album: Space → toggle",
    async () => { await page.locator('[data-testid="entityTitle"]').click(); await page.keyboard.press(" "); }, [sig("toggle")]);
  await expectSignals("album: ESC → close", () => page.keyboard.press("Escape"), [sig("close")]);

  // ESC with one of Spotify's menus open closes the menu, not the panel —
  // and then the next one closes the panel. The cookie banner (a non-modal
  // role=dialog that stays up) doesn't count.
  const menu = page.locator('#context-menu [role="menu"]');
  const menuVisible = () => menu.evaluateAll((els) => els.some((el) => el.checkVisibility()));
  const menuRow = await centered(albumRows.nth(4));
  await menuRow.click({ button: "right", position: { x: 500, y: 20 } });
  await menu.first().waitFor();
  await shot("album-menu");
  await expectSignals("album: ESC with a context menu open → no close signal", () => page.keyboard.press("Escape"), []);
  check("album: ...and Spotify closed the menu", !(await menuVisible()));
  const banner = await page.evaluate(() => !!document.querySelector("#onetrust-banner-sdk")?.checkVisibility());
  await expectSignals(`album: ESC with the menu closed → close${banner ? " (cookie banner up)" : ""}`,
    () => page.keyboard.press("Escape"), [sig("close")]);

  // Enter/Space on a focused control activate THAT control, and its click is
  // routed like any other.
  await expectSignals("album: Space on a focused row (its play button) → that row, not a toggle",
    async () => { await focusRow(albumRows.nth(5)); await page.keyboard.press(" "); }, [ctxSig(albumUri, albumHrefs[5])]);
  const actionPlay = page.locator('[data-testid="action-bar-row"] [data-testid="play-button"]');
  await expectSignals("album: Enter on the focused action-bar play → album context",
    async () => { await (await centered(actionPlay)).focus(); await page.keyboard.press("Enter"); }, [ctxSig(albumUri)]);
  await expectSignals("album: Space on the focused action-bar play → album context",
    () => page.keyboard.press(" "), [ctxSig(albumUri)]);
  const more = page.locator('[data-testid="action-bar-row"] [data-testid="more-button"]');
  if (await more.count()) {
    await expectSignals("album: Space on the focused 'more' button opens its menu (no signal)",
      async () => { await more.focus(); await page.keyboard.press(" "); }, []);
    check("album: ...the menu is open", await menuVisible());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    check("album: ...and ESC closed it", !(await menuVisible()));
  } else {
    check("album: 'more' button (no data-testid=more-button served)", true, "skipped");
  }

  // The column-header row is a [role=row] with nothing to play: a
  // double-click there does nothing at all (no toast, no signal).
  const headerRow = await centered(
    page.locator('[data-testid="album-page"] [role="row"]:has([data-testid="column-header-context-menu"])').first());
  await page.evaluate(() => document.getElementById("st-toast")?.remove());
  await expectSignals("album: header row double-click → nothing", async () => {
    const b = await headerRow.boundingBox();
    await page.mouse.dblclick(b.x + b.width * 0.6, b.y + b.height / 2);
  }, []);
  check("album: ...and no toast", (await page.locator("#st-toast").count()) === 0);

  // Ctrl+K inside the page is Strata's search.
  await expectSignals("album: Ctrl+K → search", () => page.keyboard.press("Control+k"), [sig("search")]);
  const moreCard = page.locator('[data-testid="album-page"] [data-encore-id="card"]').first();
  await moreCard.scrollIntoViewIfNeeded();
  await moreCard.hover();
  const moreHref = await moreCard.locator("a[href]").first().getAttribute("href");
  await expectSignals("album: 'More by' card play → that album's context",
    () => moreCard.locator('[data-testid="play-button"]').click(),
    [ctxSig(`spotify:album:${/\/album\/([A-Za-z0-9]+)/.exec(moreHref)?.[1]}`)]);
  check("album: page never attempted playback itself", (await playAttempts()) === 0);

  // Enter on a focused link inside a row follows the link (and plays
  // nothing). Last on the album: it leaves the page.
  const rowArtist = await centered(albumRows.nth(5).locator('a[href*="/artist/"]').first());
  await expectSignals("album: Enter on a focused artist link in a row → no signal",
    async () => { await rowArtist.focus(); await page.keyboard.press("Enter"); }, []);
  await atPath(/^\/artist\//);
  check("album: ...it followed the link", /^\/artist\//.test(await path()), await path());

  // --- playlist ---------------------------------------------------------
  await open(`/playlist/${PLAYLIST}`, "playlist");
  await cropChecks("playlist");
  const plGrid = page.locator('[data-testid="playlist-page"] [data-testid="playlist-tracklist"]');
  const plHrefs = (await rowUris(plGrid)).map(trackUri);
  check("playlist: main tracklist rows found", plHrefs.length >= 10, `${plHrefs.length} rows rendered`);
  const plUri = `spotify:playlist:${PLAYLIST}`;
  await expectSignals("playlist: row double-click → context + track",
    () => dblclickRow(plGrid.locator('[data-testid="tracklist-row"]').nth(0)), [ctxSig(plUri, plHrefs[0])]);
  await expectSignals("playlist: action-bar play → playlist context",
    () => page.locator('[data-testid="action-bar-row"] [data-testid="play-button"]').click(), [ctxSig(plUri)]);
  check("playlist: page never attempted playback itself", (await playAttempts()) === 0);

  // --- artist -------------------------------------------------------------
  await open(`/artist/${ARTIST}`, "artist");
  await cropChecks("artist");
  const popular = page.locator('[data-testid="artist-page"] [data-testid="track-list"]');
  const popHrefs = (await rowUris(popular)).map(trackUri);
  check("artist: Popular rows found", popHrefs.length >= 5, `${popHrefs.length} rows`);
  await expectSignals("artist: Popular row double-click → that track",
    () => dblclickRow(popular.locator('[data-testid="tracklist-row"]').nth(1)), [trackSig(popHrefs[1])]);
  await expectSignals("artist: action-bar play → artist context",
    () => page.locator('[data-testid="action-bar-row"] [data-testid="play-button"]').click(), [ctxSig(`spotify:artist:${ARTIST}`)]);
  const disco = page.locator('[data-testid="component-shelf"][aria-label="Discography"] [data-encore-id="card"]').first();
  await disco.scrollIntoViewIfNeeded();
  await disco.hover();
  const discoHref = await disco.locator("a[href]").first().getAttribute("href");
  await shot("artist-card-hover");
  await expectSignals("artist: Discography card play → album context",
    () => disco.locator('[data-testid="play-button"]').click(),
    [ctxSig(`spotify:album:${/\/album\/([A-Za-z0-9]+)/.exec(discoHref)?.[1]}`)]);
  check("artist: page never attempted playback itself", (await playAttempts()) === 0);

  // --- search -------------------------------------------------------------
  await page.goto(`${SPOTIFY}/search/daft%20punk`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#st-find-input");
  const landed = await boxState();
  check("search box: on load, shows the search and has the keyboard", landed?.value === "daft punk" && landed.focused, JSON.stringify(landed));
  await settled();
  await page.waitForTimeout(2500);
  await shot("search");
  await cropChecks("search");
  // The filter chips at the top of the results are reachable: nothing of
  // ours sits over them.
  const chip = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.st-main button[data-encore-id="chip"]')].find((c) => c.textContent.trim() === "Artists");
    if (!el) return null;
    const b = el.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return { inChip: el.contains(hit), top: Math.round(b.top), hit: hit?.id || hit?.tagName };
  });
  check("search: the 'Artists' filter chip is not covered (elementFromPoint lands on it)", chip?.inChip, JSON.stringify(chip));
  const songs = page.locator('[data-testid="search-tracks-result"] [data-testid="track-list"]');
  const songHrefs = (await rowUris(songs)).map(trackUri);
  check("search: Songs rows found", songHrefs.length >= 2 && songHrefs.every(Boolean), `${songHrefs.length} rows`);
  const songRow = songs.locator('[data-testid="tracklist-row"]').nth(0);
  await songRow.hover();
  await expectSignals("search: Songs row play button → that track",
    () => songRow.locator('[role="gridcell"][aria-colindex="1"] button').click(), [trackSig(songHrefs[0])]);
  const top = page.locator('[data-testid="top-result-card"]');
  await top.hover();
  const topHref = await top.locator("a[href]").first().getAttribute("href");
  const topRef = /\/(album|playlist|artist|track)\/([A-Za-z0-9]+)/.exec(topHref);
  await expectSignals("search: Top result play → its context",
    () => top.locator('[data-testid="play-button"]').click(),
    [topRef[1] === "track" ? trackSig(`spotify:track:${topRef[2]}`) : ctxSig(`spotify:${topRef[1]}:${topRef[2]}`)]);
  const artistCard = page.locator('[data-testid="artists-search-entity-shelf"] [data-encore-id="card"]').nth(1);
  await artistCard.scrollIntoViewIfNeeded();
  await artistCard.hover();
  const artistHref = await artistCard.locator("a[href]").first().getAttribute("href");
  await expectSignals("search: artist card play → artist context",
    () => artistCard.locator('[data-testid="play-button"]').click(),
    [ctxSig(`spotify:artist:${/\/artist\/([A-Za-z0-9]+)/.exec(artistHref)?.[1]}`)]);
  const episode = page.locator('[data-testid="episodes-search-entity-shelf"] [data-encore-id="card"]').first();
  if ((await episode.count()) && (await episode.locator('[data-testid="play-button"]').count())) {
    await episode.scrollIntoViewIfNeeded();
    await episode.hover();
    const epHref = await episode.locator("a[href]").first().getAttribute("href");
    await expectSignals("search: episode card play → that episode",
      () => episode.locator('[data-testid="play-button"]').click(), [trackSig(trackUri(epHref))]);
  } else {
    check("search: episode card play (no episode card with a play button served)", true, "skipped");
  }
  await shot("search-scrolled");
  check("search: page never attempted playback itself", (await playAttempts()) === 0);

  // The search box (the crop removes Spotify's own, in the global nav): in a
  // band above the results, beside the close button, holding the search and
  // with the keyboard on arrival.
  const arrived = await boxState();
  check("search box: beside the close button, centred with it",
    arrived && arrived.box[2] <= arrived.close[0] - 8 && Math.abs((arrived.box[1] + arrived.box[3]) / 2 - (arrived.close[1] + arrived.close[2]) / 2) <= 1,
    JSON.stringify(arrived));
  await shot("search-box");
  const box = page.locator("#st-find-input");
  const lenBefore = await page.evaluate(() => ((window.__probeDoc = "same"), history.length));
  await expectSignals("search box: typing → one search after the pause, Strata told",
    async () => { await box.focus(); await box.press("End"); await page.keyboard.type(" live", { delay: 60 }); },
    [sig(`query?q=${enc("daft punk live")}`)]);
  const typed = await page.evaluate(() => ({ path: location.pathname, len: history.length, doc: window.__probeDoc }));
  check("search box: searched in place (replacing the entry, same document)",
    typed.path === "/search/daft%20punk%20live" && typed.len === lenBefore && typed.doc === "same", JSON.stringify(typed));
  await page.waitForTimeout(1500);
  const shows = await page.evaluate(() => document.querySelector(".main-view-container")?.textContent.toLowerCase().includes("live") ?? false);
  check("search box: results follow the search", shows);
  await shot("search-typed");
  await expectSignals("search box: Enter → at once",
    async () => { await box.focus(); await box.press("End"); await page.keyboard.type(" 2007"); await page.keyboard.press("Enter"); },
    [sig(`query?q=${enc("daft punk live 2007")}`)]);
  check("search box: Space typed, not a play/pause", (await box.inputValue()) === "daft punk live 2007", await box.inputValue());
  await expectSignals("search box: Ctrl+K → search", () => page.keyboard.press("Control+k"), [sig("search")]);
  await box.focus();
  await expectSignals("search box: ESC → close", () => page.keyboard.press("Escape"), [sig("close")]);

  // --- in-place navigation ----------------------------------------------
  await open(`/album/${ALBUM}`, "nav-0-album");
  await page.evaluate(() => {
    window.__probeMarker = "same document";
    window.__probeLog = [];
    const t0 = performance.now();
    const log = (what) => window.__probeLog.push([what, Math.round(performance.now() - t0), document.title]);
    new MutationObserver(() => log("title")).observe(document.querySelector("title"), { childList: true, characterData: true, subtree: true });
    new MutationObserver(() => log(document.documentElement.classList.contains("st-boot") ? "veil-on" : "veil-off"))
      .observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  });
  const state = () => page.evaluate(() => ({
    marker: window.__probeMarker,
    length: history.length,
    path: location.pathname,
    title: document.title,
    veiled: document.documentElement.classList.contains("st-boot"),
    heading: document.querySelector('[data-testid="entityTitle"]')?.textContent ?? null,
  }));
  const veilOff = () => page.waitForFunction(() => !document.documentElement.classList.contains("st-boot"), null, { timeout: 4000 });

  let before = await state();
  await nav(`/playlist/${PLAYLIST}`, false);
  const veiledAtOnce = (await state()).veiled;
  await shot("nav-1-veil");
  await page.waitForFunction(() => /Top Hits/.test(document.title));
  await veilOff();
  await page.waitForTimeout(600);
  let after = await state();
  await shot("nav-1-playlist");
  check("nav album → playlist: veiled immediately", veiledAtOnce);
  check("nav album → playlist: no reload, one history entry pushed",
    after.marker === "same document" && after.length === before.length + 1, JSON.stringify(after));
  check("nav album → playlist: content changed", /Top Hits/.test(after.heading ?? ""), after.heading);
  const log = await page.evaluate(() => window.__probeLog.splice(0));
  const titleAt = log.find((e) => e[0] === "title" && /Top Hits/.test(e[2]))?.[1];
  const veilOffAt = log.find((e) => e[0] === "veil-off")?.[1];
  check("nav album → playlist: veil lifted only once the new title landed",
    titleAt !== undefined && veilOffAt !== undefined && veilOffAt >= titleAt, JSON.stringify(log));

  before = after;
  await nav("/search/foo", false);
  await page.waitForFunction(() => document.title.includes("foo"));
  await veilOff();
  await page.waitForTimeout(1200);
  after = await state();
  await shot("nav-2-search-foo");
  check("nav playlist → search/foo: pushed in place", after.marker === "same document" && after.length === before.length + 1 && after.path === "/search/foo", JSON.stringify(after));
  const opened = await boxState();
  check("nav → search: the box shows Strata's search and has the keyboard", opened?.value === "foo" && opened.focused, JSON.stringify(opened));

  before = after;
  await page.evaluate(() => window.__probeLog.splice(0));
  await nav("/search/foobar", true);
  await page.waitForFunction(() => document.title.includes("foobar"));
  await page.waitForTimeout(1500);
  after = await state();
  await shot("nav-3-search-foobar");
  check("nav search/foo → search/foobar (replace): no new entry, no reload",
    after.marker === "same document" && after.length === before.length && after.path === "/search/foobar", JSON.stringify(after));
  const searchLog = await page.evaluate(() => window.__probeLog.splice(0));
  check("nav search → search: results swap without a veil", !searchLog.some((e) => e[0] === "veil-on"), JSON.stringify(searchLog));
  const foobarShown = await page.evaluate(() => document.querySelector(".main-view-container")?.textContent.toLowerCase().includes("foobar") ?? false);
  check("nav search → search: page shows results for the new query", foobarShown || after.title.includes("foobar"), after.title);

  // Every page Strata opens is where the panel's back stops: after its own
  // navigations there is nothing to go back to, however long the history.
  check("depth 0 after Strata's own navigations", (await depth()) === 0, `history.length ${after.length}`);
  await strataBack();
  await page.waitForTimeout(1200);
  check("back at depth 0 goes nowhere", (await path()) === "/search/foobar", await path());

  // --- bounded back --------------------------------------------------------
  // Strata opens the playlist (a fresh panel, say); the user browses on to a
  // track's album inside it; back walks only that.
  await nav(`/playlist/${PLAYLIST}`, false);
  await atPath(/^\/playlist\//);
  const albumLink = page.locator('[data-testid="playlist-tracklist"] [data-testid="tracklist-row"] a[href*="/album/"]').first();
  const browse = async () => {
    await (await centered(albumLink)).click();
    await atPath(/^\/album\//);
  };
  await browse();
  check("browsing on inside the page: depth 1", (await depth()) === 1, await path());
  // A fast double-click on the arrow is one step: it stops at the playlist,
  // never walking on into the search pages the history still holds.
  await strataBack();
  await strataBack();
  await atPath(/^\/playlist\//);
  await page.waitForTimeout(1200);
  after = await state();
  await shot("nav-4-back");
  check("double back lands on the page Strata opened, no further",
    after.path === `/playlist/${PLAYLIST}` && after.marker === "same document" && (await depth()) === 0, JSON.stringify(after));
  await strataBack();
  await page.waitForTimeout(1200);
  check("back at the opened page goes nowhere", (await path()) === `/playlist/${PLAYLIST}`, await path());

  // The mouse's back button with somewhere to go: one in-page step, no
  // signal. With nowhere to go: Strata's back, and the page's own history
  // stays put (Chromium walks it on the release unless the page cancels it).
  await browse();
  await expectSignals("mouse back at depth 1 → in-page back, no signal", () => mouseButton("back"), []);
  await atPath(/^\/playlist\//);
  check("...landed on the opened page", (await path()) === `/playlist/${PLAYLIST}` && (await depth()) === 0, await path());
  await expectSignals("mouse back at depth 0 → Strata's back", () => mouseButton("back"), [sig("back")]);
  await page.waitForTimeout(800);
  check("...and the page's own history did not move", (await path()) === `/playlist/${PLAYLIST}`, await path());
  await expectSignals("mouse forward → Strata's forward", () => mouseButton("forward"), [sig("forward")]);
  await page.waitForTimeout(800);
  check("...and the page's own history did not move", (await path()) === `/playlist/${PLAYLIST}`, await path());
  const focusPage = async () => (await centered(page.locator('[data-testid="entityTitle"]'))).click();
  await focusPage();
  await expectSignals("Alt+← at depth 0 → Strata's back", () => page.keyboard.press("Alt+ArrowLeft"), [sig("back")]);
  await expectSignals("Alt+→ → Strata's forward", () => page.keyboard.press("Alt+ArrowRight"), [sig("forward")]);
  await browse();
  await focusPage();
  await expectSignals("Alt+← at depth 1 → in-page back, no signal", () => page.keyboard.press("Alt+ArrowLeft"), []);
  await atPath(/^\/playlist\//);
  check("...landed on the opened page", (await path()) === `/playlist/${PLAYLIST}`, await path());

  // Routing still works on a page reached in place.
  const plRows = page.locator('[data-testid="playlist-page"] [data-testid="playlist-tracklist"] [data-testid="tracklist-row"]');
  const firstHref = trackUri(await plRows.nth(0).locator('a[href*="/track/"]').first().getAttribute("href"));
  await expectSignals("after in-place nav: playlist row double-click → context + track",
    () => dblclickRow(plRows.nth(0)), [ctxSig(`spotify:playlist:${PLAYLIST}`, firstHref)]);
  check("navigation: page never attempted playback itself", (await playAttempts()) === 0);

  // A page that redirects itself by replace (signed out, Liked Songs goes to
  // the home page) has browsed nowhere: no back.
  // (The entry's stack position, as the script stamps it: Strata's push is
  // one step; a redirect by push would be a second.)
  const entry = () => page.evaluate(() => history.state?.__strataIdx);
  const entryBefore = await entry();
  await nav("/collection/tracks", false);
  await page.waitForFunction(() => location.pathname !== "/collection/tracks", null, { timeout: 8000 });
  await page.waitForTimeout(800);
  const redirected = await path();
  const entryAfter = await entry();
  await shot("nav-5-liked-redirect");
  check("signed-out Liked Songs redirected itself by replace",
    redirected !== "/collection/tracks" && entryAfter === entryBefore + 1, `${redirected}, entry ${entryBefore} → ${entryAfter}`);
  check("...depth 0: no back arrow", (await depth()) === 0);
  await strataBack();
  await page.waitForTimeout(1200);
  check("...and back goes nowhere", (await path()) === redirected, await path());

  // --- album play counts ---------------------------------------------------
  // The web player leaves the Plays column off album pages; the script puts
  // it back from the album's own GraphQL reply. Checked against that reply as
  // the probe sees it, a relinked (remastered) album included: its rows link
  // the relinked track, not the one the reply lists first.
  const replyPlays = new Map();
  context.on("response", async (res) => {
    if (!res.url().includes("/pathfinder/")) return;
    try {
      const body = await res.json();
      for (const item of body?.data?.albumUnion?.tracksV2?.items ?? []) {
        const t = item?.track;
        for (const uri of [t?.uri, t?.relinkingInformation?.linkedTrack?.uri]) if (uri) replyPlays.set(uri, t.playcount);
      }
    } catch {}
  });
  const grouped = (raw) => (Number(raw) >= 1 ? new Intl.NumberFormat("en").format(Number(raw)) : "");
  const playsColumn = () =>
    page.evaluate(() => {
      const grid = document.querySelector('[data-testid="album-page"] [data-testid="track-list"]');
      if (!grid) return null;
      const box = (el) => {
        const r = el?.getBoundingClientRect();
        return r && { left: Math.round(r.left), right: Math.round(r.right) };
      };
      const head = grid.querySelector('[role="row"][aria-rowindex="1"] > .st-plays');
      return {
        template: grid.style.getPropertyValue("--grid-template-columns"),
        header: head && { text: head.textContent, ...box(head) },
        rows: [...grid.querySelectorAll('[data-testid="tracklist-row"]')].map((row) => {
          const href = row.querySelector('a[href*="/track/"]')?.getAttribute("href") ?? "";
          const cell = row.querySelector(":scope > .st-plays");
          return {
            uri: href.includes("/track/") ? `spotify:track:${href.split("/track/")[1]}` : null,
            text: cell?.textContent ?? null,
            font: cell?.firstElementChild ? getComputedStyle(cell.firstElementChild).fontSize : null,
            cell: box(cell),
            title: box(row.querySelector(':scope > [aria-colindex="2"]')),
            duration: box(row.querySelector(':scope > [aria-colindex="3"]')),
          };
        }),
      };
    });
  async function playsChecks(name, album) {
    await nav(`/album/${album}`, false);
    await page.waitForFunction(
      (id) => location.pathname === `/album/${id}` &&
        !!document.querySelector('[data-testid="album-page"] [data-testid="track-list"][data-st-plays] [data-testid="tracklist-row"] .st-plays'),
      album,
    );
    await page.waitForTimeout(600);
    await shot(`plays-${name}`);
    const col = await playsColumn();
    check(`${name}: the grid takes a Plays track`, /\[var1\].*\[last\]/.test(col?.template ?? ""), col?.template);
    check(`${name}: header reads Plays, over the cells`,
      col?.header?.text === "Plays" && col.rows[0]?.cell && Math.abs(col.header.left - col.rows[0].cell.left) <= 1, JSON.stringify(col?.header));
    const wrong = col.rows.filter((r) => r.uri && r.text !== grouped(replyPlays.get(r.uri)));
    const filled = col.rows.filter((r) => r.text);
    check(`${name}: every row shows its count from the reply`, col.rows.length > 0 && wrong.length === 0 && filled.length > 0,
      wrong.length ? wrong.slice(0, 3).map((r) => `${r.uri} "${r.text}" ≠ "${grouped(replyPlays.get(r.uri))}"`).join("; ") : `${filled.length}/${col.rows.length} filled, e.g. ${filled[0]?.text}`);
    const r0 = col.rows[0];
    check(`${name}: the cell sits between title and duration, in Spotify's 14px type`,
      r0?.cell && r0.cell.left >= r0.title.right - 1 && r0.cell.right <= r0.duration.left + 1 && r0.font === "14px", JSON.stringify(r0));
  }
  await playsChecks("Discovery", ALBUM);
  await playsChecks("Nevermind (Remastered, relinked)", RELINKED_ALBUM);

  // Scrolled into the tracklist, the column header sticks to the top of the
  // page, not 64px below it where Spotify's (cropped-away) top bar would
  // end; and its hover-only "Change visible columns" button stays clear of
  // the close button.
  const stuck = await page.evaluate(async () => {
    const main = document.querySelector(".st-main");
    const scroller = [...main.querySelectorAll("*")].find(
      (el) => el.scrollHeight > el.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(el).overflowY),
    );
    const grid = document.querySelector('[data-testid="album-page"] [data-testid="track-list"]');
    scroller.scrollTop += grid.getBoundingClientRect().top - main.getBoundingClientRect().top + grid.offsetHeight / 2;
    await new Promise((r) => setTimeout(r, 600));
    const head = grid.querySelector('[role="row"][aria-rowindex="1"]');
    const columns = head.closest(".st-stick")?.querySelector(":scope > button")?.getBoundingClientRect();
    const close = document.getElementById("st-close").getBoundingClientRect();
    return {
      header: Math.round(head.getBoundingClientRect().top),
      page: Math.round(main.getBoundingClientRect().top),
      columnsRight: columns && Math.round(columns.right),
      closeLeft: Math.round(close.left),
    };
  });
  await shot("plays-header-stuck");
  check("scrolled: the column header sticks to the top of the page", Math.abs(stuck.header - stuck.page) <= 1, JSON.stringify(stuck));
  check("...its column button clear of the close button", stuck.columnsRight != null && stuck.columnsRight < stuck.closeLeft, JSON.stringify(stuck));

  const churn = await page.evaluate(() => new Promise((done) => {
    let n = 0;
    const mo = new MutationObserver((records) => (n += records.length));
    mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
    setTimeout(() => (mo.disconnect(), done(n)), 1500);
  }));
  check("plays column settles: no mutation loop", churn < 50, `${churn} mutation records in 1.5 s`);

  // Only what was meant to sit below the cropped-away top bar moves up:
  // search's Songs tab sticks its header below the filter chips the crop
  // keeps (which must stay clickable), and the discography's sort bar,
  // sticky by stylesheet, goes to the top like a header.
  const scrolledSticky = (find) =>
    page.evaluate(async (find) => {
      const main = document.querySelector(".st-main");
      const scroller = [...main.querySelectorAll("*")].find(
        (el) => el.scrollHeight > el.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(el).overflowY),
      );
      scroller.scrollTop = Math.min(900, scroller.scrollHeight - scroller.clientHeight);
      await new Promise((r) => setTimeout(r, 700));
      const top = main.getBoundingClientRect().top;
      const sticky = [...main.querySelectorAll("*")].filter((el) => getComputedStyle(el).position === "sticky");
      const bar = sticky.find((el) => new RegExp(find).test(el.textContent));
      const head = sticky.find((el) => el.querySelector('[role="row"][aria-rowindex="1"]'));
      const blocked = bar
        ? [...bar.querySelectorAll("a, button")].filter((b) => {
            const r = b.getBoundingClientRect();
            const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return r.width > 0 && !bar.contains(hit);
          }).map((b) => b.textContent.trim())
        : null;
      const at = (el) => el && Math.round(el.getBoundingClientRect().top - top);
      return { bar: at(bar), barBottom: bar && Math.round(bar.getBoundingClientRect().bottom - top), head: at(head), blocked };
    }, find);
  await nav(`/search/${enc("daft punk")}/tracks`, false);
  await page.waitForSelector('.st-main [role="grid"] [role="row"][aria-rowindex="1"]');
  await page.waitForTimeout(1500);
  const songTab = await scrolledSticky("Songs");
  await shot("search-songs-scrolled");
  check("search Songs scrolled: the filter chips stay on top and clickable, the header below them",
    songTab.bar === 0 && songTab.blocked?.length === 0 && songTab.head >= songTab.barBottom - 16, JSON.stringify(songTab));
  await nav(`/artist/${ARTIST}/discography/all`, false);
  await page.waitForSelector('.st-main [data-sortbox-label]');
  await page.waitForTimeout(1500);
  const discography = await scrolledSticky("Release date|All");
  await shot("discography-scrolled");
  check("discography scrolled: its sort bar sticks to the top of the page", discography.bar === 0, JSON.stringify(discography));
  await page.evaluate(() => {
    const scroller = [...document.querySelectorAll(".st-main *")].find(
      (el) => el.scrollHeight > el.clientHeight + 200 && /auto|scroll/.test(getComputedStyle(el).overflowY),
    );
    scroller.scrollTop = 0;
  });

  // --- preloading ------------------------------------------------------------
  // `__strataPreload(paths, n)` (spotify_view.rs preload_spotify_view) visits
  // each page in place, rests on the last and signals /preloaded?n=<n>. It
  // must work with no animation frames (a hidden view), the page it rests on
  // must be up within a few frames of showing, anything Strata routes itself
  // must end it, and a frozen page (TrySuspend) must send nothing.
  const preloaded = (n) => sig(`preloaded?n=${n}`);
  async function preloadSignal(n, ms = 30000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !signals.includes(preloaded(n))) await page.waitForTimeout(25);
    return signals.includes(preloaded(n));
  }
  /** Frames from letting rAF run again until the album is cropped, unveiled
   *  and carries its Plays column. */
  const framesToShow = (p) =>
    p.evaluate(() => new Promise((done) => {
      window.__hide(false);
      let n = 0;
      const tick = () => {
        n++;
        const up = !document.documentElement.classList.contains("st-boot") && document.querySelector(".st-main") &&
          document.querySelector('[data-testid="album-page"] [data-testid="tracklist-row"] .st-plays');
        if (up || n > 240) done(n);
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }));
  {
    const entries = await page.evaluate(() => history.length);
    let t = Date.now();
    await page.evaluate(([p, n]) => window.__strataPreload(p, n), [[`/artist/${ARTIST}`, `/album/${ALBUM}`], 1]);
    const ok = await preloadSignal(1);
    check("preload: artist then album, signalled", ok, `${Date.now() - t} ms`);
    check("preload: rests on the album, history unchanged",
      (await path()) === `/album/${ALBUM}` && (await page.evaluate(() => history.length)) === entries, await path());
    t = Date.now();
    await nav(`/artist/${ARTIST}`, false);
    await page.waitForFunction(() => !document.documentElement.classList.contains("st-boot") &&
      !!document.querySelector('[data-testid="artist-page"] [data-testid="tracklist-row"]'), null, { polling: "raf" });
    check("preloaded artist opens from Spotify's cache", Date.now() - t < 1500, `${Date.now() - t} ms to its rows`);

    await page.evaluate(([p, n]) => window.__strataPreload(p, n), [[`/artist/${RELINKED_ARTIST}`, `/album/${RELINKED_ALBUM}`], 2]);
    await nav(`/album/${ALBUM}`, false);
    await page.waitForTimeout(6000);
    check("a page Strata opens ends the preload: no signal, no move",
      !signals.includes(preloaded(2)) && (await path()) === `/album/${ALBUM}`, await path());

    // The backend plans a show from the probe's answer: once it has
    // answered, the preload must not move the page.
    await page.evaluate(([p, n]) => window.__strataPreload(p, n), [[`/artist/${RELINKED_ARTIST}`, `/album/${RELINKED_ALBUM}`], 5]);
    const answered = await page.evaluate(PAGE_PROBE);
    await page.waitForTimeout(6000);
    check("the page probe stops a preload: the page stays where it answered",
      !signals.includes(preloaded(5)) && (await path()) === answered, `answered ${answered}, now ${await path()}`);

    await page.evaluate(() => window.__hide(true));
    t = Date.now();
    await page.evaluate(([p, n]) => window.__strataPreload(p, n), [[`/artist/${HIDDEN_ARTIST}`, `/album/${HIDDEN_ALBUM}`], 3]);
    check("preload with no animation frames (hidden): signalled", await preloadSignal(3), `${Date.now() - t} ms`);
    check("...rests on the album", (await path()) === `/album/${HIDDEN_ALBUM}`, await path());
    const frames = await framesToShow(page);
    check("...and once shown, the album is up within 3 frames", frames <= 3, `${frames} frame(s)`);
    await shot("preload-hidden-shown");

    // What the page sends while frozen, once what the freeze itself flushes
    // has gone: a burst in the first second (token, events, analytics), then
    // stray beacons for a few seconds (seen up to +5.7 s). A service worker
    // isn't frozen with the page, so its requests are listed apart.
    const pageCdp = await context.newCDPSession(page);
    const sent = [];
    const onRequest = (r) => {
      let from = "worker";
      try {
        from = r.frame().page() === page ? "page" : "other page";
      } catch {}
      sent.push({ from, url: r.url().split("?")[0], at: Date.now() });
    };
    context.on("request", onRequest);
    const frozenAt = Date.now();
    await pageCdp.send("Page.setWebLifecycleState", { state: "frozen" });
    await new Promise((r) => setTimeout(r, 25000));
    context.off("request", onRequest);
    await pageCdp.send("Page.setWebLifecycleState", { state: "active" });
    const list = (rs) => rs.map((r) => `${r.from} +${r.at - frozenAt}ms ${r.url}`).join(", ") || "none";
    const late = sent.filter((r) => r.from === "page" && r.at - frozenAt >= 10000);
    console.log(`  frozen 25 s, everything sent: ${list(sent)}`);
    check("frozen page (TrySuspend's equivalent) goes quiet: nothing of its own from 10 s to 25 s", late.length === 0, list(late));
    check("...and is alive once thawed", (await page.evaluate(PAGE_PROBE)) === `/album/${HIDDEN_ALBUM}`);
  }
  {
    // A view created for a preload: the backend evals the call as soon as the
    // hook answers, long before the web player's shell is up.
    const fresh = await context.newPage();
    const t = Date.now();
    await fresh.goto(`${SPOTIFY}/artist/${RELINKED_ARTIST}`, { waitUntil: "commit" });
    await fresh.waitForFunction(() => typeof window.__strataPreload === "function");
    await fresh.evaluate(() => window.__hide(true));
    await fresh.evaluate(([p, n]) => window.__strataPreload(p, n), [[`/artist/${RELINKED_ARTIST}`, `/album/${RELINKED_ALBUM}`], 4]);
    check("preload in a fresh hidden document: signalled", await preloadSignal(4, 40000), `${Date.now() - t} ms from navigation`);
    check("...rests on the album", (await fresh.evaluate(() => location.pathname)) === `/album/${RELINKED_ALBUM}`);
    const frames = await framesToShow(fresh);
    check("...and once shown, the album is up within 3 frames", frames <= 3, `${frames} frame(s)`);
    await fresh.screenshot({ path: resolve(out, "preload-fresh-shown.png") });
    await fresh.close();
  }

  // --- a failed load --------------------------------------------------------
  // The error page a failed load leaves ("can't reach this page") still
  // reports the URL it failed on, but there is no web player in it: the
  // backend's page probe (PAGE_PROBE in spotify_view.rs) must say so, and the
  // in-page eval's fallback must reach the web player from there — a
  // relative URL would resolve against chrome-error:// and be blocked.
  check("page probe: answers the web player's path", (await page.evaluate(PAGE_PROBE)) === (await path()));
  const failing = `${SPOTIFY}/album/${ALBUM}`;
  await page.route(failing, (route) => route.abort("internetdisconnected"));
  await page.goto(failing).catch(() => {});
  let errorDoc = null;
  for (let i = 0; i < 40 && !errorDoc?.startsWith("chrome-error:"); i++) {
    errorDoc = await page.evaluate(() => location.href).catch(() => null); // still swapping documents
    await page.waitForTimeout(250);
  }
  await shot("error-page");
  check("page probe: no answer from the error page", (await page.evaluate(PAGE_PROBE)) === null, `${page.url()} shows ${errorDoc}`);
  await page.unroute(failing);
  await nav(`/playlist/${PLAYLIST}`, false).catch(() => {}); // the document goes away mid-eval
  await page.waitForURL(`${SPOTIFY}/playlist/${PLAYLIST}`);
  await settled();
  check("from the error page, the in-page eval lands on the web player",
    (await page.evaluate(PAGE_PROBE)) === `/playlist/${PLAYLIST}`, page.url());
} catch (e) {
  check("probe ran to completion", false, e.stack ?? String(e));
  await shot("crash").catch(() => {});
} finally {
  await browser.close();
}

for (const e of pageErrors) {
  console.log(`page error after "${e.after}": ${e.message} ${e.stack.split("\n")[1]?.trim() ?? ""}`);
}
check("no uncaught page errors naming the injected script",
  !pageErrors.some((e) => /__strata|strata\.invalid|\bst-[a-z]/.test(e.message + e.stack)),
  `${pageErrors.length} page error(s) in total, listed above`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed. Screenshots: ${out}`);
process.exit(failed.length ? 1 : 0);
