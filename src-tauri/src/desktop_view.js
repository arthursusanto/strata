// Injected into the Spotify desktop client's own interface (its `xpui` page)
// over the DevTools protocol, when Strata shows the client's pages inside its
// window (desktop_view.rs). The client is Strata's own hidden, logged-in
// player; its window sits in a child of Strata's window. Five jobs:
//
//  1. CROP, while Strata shows the client (`crop(true)`): every sibling of
//     the main view's ancestor chain is hidden (global nav, sidebars, the
//     now-playing bar) and the chain flattened, so the main view fills the
//     window, 64px down: the client draws its window buttons natively in
//     that top band, and Strata places the window that far up, out of view.
//  2. ROUTE through the client's own router (a memory history found in its
//     React tree): `open(path)` is an in-app route, not a deep link (which
//     costs a second, spent starting a second Spotify process). `ready()`
//     resolves once the page routed to is drawn, for Strata to reveal it.
//     While cropped the router is bounded: back and forward move within the
//     user's own browsing since Strata opened a page, and past it are
//     Strata's.
//  3. CHROME the panel needs and the crop removes: a close button, and on
//     the search page a search box. Escape closes, Ctrl+K toggles search,
//     Alt+arrows and the mouse's side buttons go back and forward (bounded).
//  4. PRELOAD (`preload(paths)`): visit pages in turn while hidden, so their
//     data is in the client's cache when they are opened.
//  5. YOUR LIBRARY (`open("library")`): Spotify's library is its left
//     sidebar. While cropped it is kept open in memory (not collapsed to its
//     icon strip) and the library panel shows it alone; an item opened from
//     it shows its page, and back returns to the library. The sidebar state
//     the user saved is never written over.
//  6. SIGNAL Strata through the DevTools binding `__strataSignal` (a JSON
//     string): close, back, forward, search, query (what the search box
//     searched), played (a play control started something: Strata returns
//     to its canvas), dpr (the scale the client draws at changed). Playback
//     itself is the client's own; nothing here blocks or reroutes it.
//
// Nothing here acts while the crop is off, so the client looks and behaves
// as itself whenever the user raises its real window.
//
// Selectors prefer data-testid; where a control has none, its aria-label is
// used, which is English-only, marked "(English)".

(() => {
  if (window.__strataDesk) return;

  const CSS = `
/* The crop: the main view alone, 64px down (the band is cut off by
   Strata's placement of the window). */
html.st-embed .st-hide { display: none !important; }
html.st-embed .st-pass {
  display: block !important; position: relative !important; inset: auto !important;
  width: 100% !important; height: 100% !important;
  min-width: 0 !important; min-height: 0 !important;
  max-width: none !important; max-height: none !important;
  margin: 0 !important; padding: 0 !important; border: 0 !important; border-radius: 0 !important;
  gap: 0 !important; grid-template: none !important; grid-template-areas: none !important;
  overflow: hidden !important; transform: none !important; filter: none !important;
  contain: none !important; clip-path: none !important; will-change: auto !important;
}
html.st-embed { --st-band: 64px; --st-find: 0px; }
html.st-embed.st-searching { --st-find: 56px; }
html.st-embed .st-main {
  position: relative !important; grid-area: auto !important;
  top: calc(var(--st-band) + var(--st-find)) !important;
  width: 100% !important; height: calc(100% - var(--st-band) - var(--st-find)) !important;
  min-width: 0 !important; min-height: 0 !important;
  margin: 0 !important; padding: 0 !important; border-radius: 0 !important;
}
/* Bars that stick below the top bar the crop removes stick to the top. A
   tracklist header's own hover-only "Change visible columns" button moves
   16px in, out from under the close button. */
html.st-embed .st-stick { top: 0 !important; }
html.st-embed .st-stick[role="presentation"] > button { margin-right: 16px !important; }
/* The library panel: the sidebar alone, without its resize bar; its title
   (which would collapse it to its icon strip, English) inert; its header's
   own buttons clear of the close button. */
html.st-embed .st-main [data-testid="LayoutResizer__resize-bar"] { display: none !important; }
html.st-embed .st-main button[aria-label="Collapse Your Library"] { pointer-events: none !important; }
/* Spotify's expanded library is a history entry of its own: not in the panel. */
html.st-embed #Desktop_LeftSidebar_Id.st-main button[aria-label="Expand Your Library"] { display: none !important; }
/* Collapsing the sidebar back as the crop ends (a real click: see collapseTarget). */
html.st-embed.st-restoring .st-main button[aria-label="Collapse Your Library"],
html.st-embed.st-restoring .st-main button[aria-label="Minimize Your Library"] { pointer-events: auto !important; }
html.st-embed #Desktop_LeftSidebar_Id.st-main header { padding-right: 40px !important; box-sizing: border-box !important; }
/* The panel's close button: a glass disc at the page's top right, in the
   gutter right of the rows' own buttons. */
.st-close {
  position: fixed; top: calc(var(--st-band, 64px) + 14px); right: 8px; z-index: 2147483600;
  box-sizing: border-box; width: 28px; height: 28px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: 0; border-radius: 50%; cursor: pointer;
  color: rgba(255, 255, 255, 0.92); background: rgba(30, 32, 38, 0.42);
  -webkit-backdrop-filter: blur(14px) saturate(1.8); backdrop-filter: blur(14px) saturate(1.8);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.34), inset 0 0 0 1px rgba(255, 255, 255, 0.14),
    inset 0 -7px 12px -9px rgba(255, 255, 255, 0.3), 0 4px 14px rgba(0, 0, 0, 0.38);
}
.st-close:hover { background: rgba(62, 64, 72, 0.55); color: #fff; }
.st-close:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.85); outline-offset: 2px; }
.st-close svg { display: block; pointer-events: none; }
/* The search page's search box, in a band above the results. */
.st-find {
  position: fixed; left: 0; right: 0; top: var(--st-band, 64px); height: 56px; box-sizing: border-box;
  z-index: 2147483300; display: flex; align-items: center; padding: 0 48px 0 16px;
}
.st-find__box {
  flex: 1; min-width: 0; height: 36px; box-sizing: border-box;
  display: flex; align-items: center; gap: 10px; padding: 0 14px; border-radius: 18px;
  background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.6); cursor: text;
}
.st-find__box:focus-within { background: rgba(255, 255, 255, 0.11); border-color: rgba(255, 255, 255, 0.45); }
.st-find__input {
  flex: 1; min-width: 0; background: none; border: 0; outline: none; padding: 0; margin: 0;
  color: #fff; font-family: inherit; font-size: 14px; font-weight: 500; line-height: 1.2;
}
.st-find__input::placeholder { color: rgba(255, 255, 255, 0.5); }
`;

  let cropped = false;

  function addStyle() {
    if (document.getElementById("st-desk-style")) return;
    const style = document.createElement("style");
    style.id = "st-desk-style";
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  // --- signals -------------------------------------------------------------

  function signal(kind, extra) {
    if (typeof window.__strataSignal !== "function") return;
    try {
      window.__strataSignal(JSON.stringify({ kind, ...extra }));
    } catch {}
  }

  // --- the client's router -------------------------------------------------
  // A memory history (`entries`, `index`, `push`, `replace`, `go`), held in a
  // React context near the root. Found by walking the fiber tree once.

  let historyCache = null;
  const isHistory = (v) =>
    v && typeof v === "object" && typeof v.push === "function" && typeof v.replace === "function" &&
    typeof v.listen === "function" && Array.isArray(v.entries) && v.location &&
    typeof v.location.pathname === "string";

  function clientHistory() {
    if (historyCache) return historyCache;
    const root = document.getElementById("main");
    const key = root && Object.keys(root).find((k) => k.startsWith("__reactContainer$"));
    let fiber = key && root[key];
    if (fiber && fiber.stateNode && fiber.stateNode.current) fiber = fiber.stateNode.current;
    const stack = fiber ? [fiber] : [];
    const seen = new Set();
    while (stack.length) {
      const f = stack.pop();
      if (!f || seen.has(f)) continue;
      seen.add(f);
      const p = f.memoizedProps;
      for (const v of [p, p && p.value, p && p.history, p && p.value && p.value.history, p && p.value && p.value.navigator]) {
        if (isHistory(v)) {
          bound(v);
          return (historyCache = v);
        }
      }
      if (f.child) stack.push(f.child);
      if (f.sibling) stack.push(f.sibling);
    }
    return null;
  }

  const path = () => clientHistory()?.location.pathname ?? null;

  /** The router keeps paths decoded ("/search/daft punk"); Strata sends
   *  them encoded. */
  const decoded = (p) => {
    try {
      return decodeURIComponent(p || "");
    } catch {
      return p || "";
    }
  };
  const samePath = (a, b) => decoded(a) === decoded(b);

  /** A path Strata may route to: the pages desktop_view.rs builds. */
  const PAGE = /^\/(?:(?:album|artist|playlist)\/[A-Za-z0-9]{1,64}|collection\/tracks|search(?:\/[^/?#]+)?)$/;

  const kindOf = (p) => (/^\/search(\/|$)/.test(p || "") ? "search" : (/^\/(album|artist|playlist)\//.exec(p || "") || [])[1] || (p === "/collection/tracks" ? "liked" : "other"));

  // Bounded back and forward: `home` is the history index Strata last opened
  // a page at, `top` the furthest the user's own browsing has gone since.
  // While cropped, the router moves only between them; past them, back and
  // forward are Strata's (its overlay history). The client's own back and
  // forward (its handling of the mouse's side buttons, which never reach the
  // page as DOM events, and of its shortcuts) call the router directly, so
  // the router itself is bounded.
  let home = 0;
  let top = 0;
  const depth = () => Math.max(0, (clientHistory()?.index ?? 0) - home);

  function bound(h) {
    const { go, push } = h;
    const step = (n) => {
      if (n < 0 && pageOverLibrary && h.index === libraryAt) {
        pageOverLibrary = false;
        apply();
        chrome();
        return;
      }
      const to = h.index + n;
      if (to >= home && to <= top) return go.call(h, n);
      signal(n < 0 ? "back" : "forward");
    };
    h.go = function (n) {
      return cropped && typeof n === "number" && n !== 0 ? step(n) : go.apply(h, arguments);
    };
    for (const [name, n] of [["goBack", -1], ["goForward", 1]]) {
      const own = h[name];
      h[name] = function () {
        return cropped ? step(n) : own.apply(h, arguments);
      };
    }
    h.push = function () {
      const r = push.apply(h, arguments);
      top = h.index;
      return r;
    };
  }

  /** Back (-1) or forward (1), bounded (see `bound`). */
  function move(n) {
    const h = clientHistory();
    if (h) h.go(n);
    else signal(n < 0 ? "back" : "forward");
  }

  // --- crop ----------------------------------------------------------------

  const ROOTS = [".main-view-container", "#main-view", "main"];
  const FLOATING = 'dialog, [role="menu"], [role="dialog"], [role="tooltip"], [role="listbox"]';

  // Your Library: the history index Strata opened it at; there the panel
  // shows the sidebar instead of the main view.
  const SIDEBAR = "#Desktop_LeftSidebar_Id";
  let libraryAt = null;
  const sidebar = () => document.querySelector(SIDEBAR);
  // The page already under the library, opened from it: Spotify adds no
  // history entry for that (its history turns a push to the current path
  // into a replace), so the page shows at the library's own entry, and
  // back from it is the library again.
  let pageOverLibrary = false;
  const inLibrary = () => libraryAt !== null && !pageOverLibrary && clientHistory()?.index === libraryAt;
  /** A press on a library item holds the library on screen (see `pressed`). */
  let holdLibrary = false;

  /** The client's main view (where pages are), whatever the crop shows. */
  const mainView = () => {
    for (const sel of ROOTS) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return null;
  };
  /** What the crop shows: the library, or the main view. */
  const findMain = () => (inLibrary() || holdLibrary ? sidebar() : mainView());

  /** Whether `el` (a FLOATING element in `within`) floats over the page: a
   *  dialog, or positioned fixed or absolute, itself or by an ancestor up to
   *  `within`. A static list with a listbox role (the library's) doesn't. */
  function floats(el, within) {
    if (el.tagName === "DIALOG") return true;
    for (let n = el; n; n = n.parentElement) {
      const p = getComputedStyle(n).position;
      if (p === "fixed" || p === "absolute") return true;
      if (n === within) break;
    }
    return false;
  }

  let marked = new Set();
  function apply() {
    // A sidebar mounted collapsed (a reload of the interface, say) is
    // opened, as the crop keeps it.
    if (cropped && !restoring && collapsed()) openSidebar();
    const main = findMain();
    if (!main || !document.body || !document.body.contains(main)) return;
    const chain = new Set();
    for (let n = main; n; n = n.parentElement) chain.add(n);
    const next = new Set();
    // Idempotent: a redundant class write would re-trigger the observer. One
    // role each: the sidebar is hidden for a page and the target for the
    // library.
    const mark = (el, cls) => {
      for (const other of ["st-hide", "st-pass", "st-main"]) if (other !== cls && el.classList.contains(other)) el.classList.remove(other);
      if (!el.classList.contains(cls)) el.classList.add(cls);
      next.add(el);
    };
    mark(main, "st-main");
    for (const n of chain) {
      if (n === main) continue;
      mark(n, "st-pass");
      for (const child of n.children) {
        if (chain.has(child) || child.classList.contains("st-keep")) continue;
        const tag = child.tagName;
        if (tag === "HEAD" || tag === "SCRIPT" || tag === "STYLE" || tag === "LINK") continue;
        // Menus, dialogs and tooltips are portalled to body level.
        if ((child.matches(FLOATING) && floats(child, child)) || [...child.querySelectorAll(FLOATING)].some((f) => floats(f, child))) continue;
        mark(child, "st-hide");
      }
    }
    for (const el of marked) if (!next.has(el)) el.classList.remove("st-hide", "st-pass", "st-main");
    marked = next;
  }

  function unmark() {
    for (const el of marked) el.classList.remove("st-hide", "st-pass", "st-main");
    marked = new Set();
    for (const el of document.querySelectorAll(".st-stick")) el.classList.remove("st-stick");
  }

  // --- sticky bars ---------------------------------------------------------

  const TOP_BAR = "64px";
  function stickyHeaders(main) {
    for (const head of main.querySelectorAll('[role="grid"] [role="row"][aria-rowindex="1"]')) {
      const grid = head.closest('[role="grid"]');
      for (let n = head; n && n !== grid; n = n.parentElement) {
        if (n.classList.contains("st-stick") || getComputedStyle(n).position === "sticky") {
          const below = n.style.top === TOP_BAR;
          if (n.classList.contains("st-stick") !== below) n.classList.toggle("st-stick", below);
          break;
        }
      }
    }
    stuckBars(main);
  }

  function stuckBars(main) {
    const r = main.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    const y = r.top + parseFloat(TOP_BAR) + 2;
    for (const x of [r.left + 40, r.left + r.width / 2, r.right - 60]) {
      for (const el of document.elementsFromPoint(x, y)) {
        if (el === main || !main.contains(el) || el.classList.contains("st-stick")) continue;
        const cs = getComputedStyle(el);
        if (cs.position === "sticky" && cs.top === TOP_BAR) el.classList.add("st-stick");
      }
    }
  }

  // --- chrome --------------------------------------------------------------

  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(size, d) {
    const svg = document.createElementNS(SVG_NS, "svg");
    for (const [k, v] of Object.entries({
      viewBox: "0 0 16 16", width: size, height: size, fill: "none",
      stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "aria-hidden": "true",
    })) svg.setAttribute(k, v);
    const p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
    return svg;
  }

  function closeButton() {
    if (!document.body || document.getElementById("st-close")) return;
    const btn = document.createElement("button");
    btn.id = "st-close";
    btn.type = "button";
    btn.className = "st-close st-keep";
    btn.setAttribute("aria-label", "Close");
    btn.title = "Close (Esc)";
    btn.appendChild(icon(12, "M3.5 3.5l9 9M12.5 3.5l-9 9"));
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      signal("close");
    });
    document.body.appendChild(btn);
  }

  // The query routes on every keystroke, once a frame, with no debounce:
  // Spotify's search service takes 1.1 to 1.4 s to answer each query
  // (measured 2026-11-12), so results come that long after the last key,
  // and a debounce would only add to it. Each keystroke is one search
  // request; none was refused in a fast typing burst.
  const MAX_QUERY = 200; // desktop_view.rs / spotify_view.rs MAX_QUERY_CHARS
  let searchFrame = 0;
  // The client moves the keyboard to its main view after a route; while the
  // user types, the box keeps it (until a click or Tab, or the hold ends).
  const SEARCH_HOLD_MS = 4000;
  let holdUntil = 0;
  function holdSearchFocus(input) {
    input.focus({ preventScroll: true });
    holdUntil = performance.now() + SEARCH_HOLD_MS;
  }
  document.addEventListener("focusin", (e) => {
    const input = document.getElementById("st-find-input");
    if (cropped && input && e.target !== input && performance.now() < holdUntil) input.focus({ preventScroll: true });
  }, true);
  window.addEventListener("pointerdown", () => (holdUntil = 0), true);
  window.addEventListener("keydown", (e) => e.key === "Tab" && (holdUntil = 0), true);

  function pathQuery(p) {
    const m = /^\/search\/([^/]+)/.exec(p || "");
    if (!m) return "";
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1]; // already decoded by the router ("100%")
    }
  }
  const searchPath = (q) => (q === "" || q === "." || q === ".." ? "/search" : `/search/${encodeURIComponent(q)}`);

  function searchFor(raw) {
    cancelAnimationFrame(searchFrame);
    // A result opened meanwhile: the box's search is over.
    if (kindOf(path()) !== "search") return;
    const q = raw.trim().slice(0, MAX_QUERY);
    if (q === pathQuery(path())) return;
    const input = document.getElementById("st-find-input");
    if (input && document.activeElement === input) holdSearchFocus(input);
    const h = clientHistory();
    if (!h) return;
    h.replace(searchPath(q));
    home = top = h.index;
    signal("query", { q });
  }

  function searchBox() {
    const root = document.documentElement;
    const searching = cropped && !inLibrary() && kindOf(path()) === "search";
    if (root.classList.contains("st-searching") !== searching) root.classList.toggle("st-searching", searching);
    const existing = document.getElementById("st-find");
    if (!searching) {
      cancelAnimationFrame(searchFrame);
      existing?.remove();
      return;
    }
    if (existing || !document.body) return;
    const bar = document.createElement("div");
    bar.id = "st-find";
    bar.className = "st-find st-keep";
    const box = document.createElement("label");
    box.className = "st-find__box";
    const input = document.createElement("input");
    input.id = "st-find-input";
    input.className = "st-find__input";
    input.type = "text";
    input.maxLength = MAX_QUERY;
    input.placeholder = "Search all of Spotify…";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "Search all of Spotify");
    input.value = pathQuery(path());
    input.addEventListener("input", () => {
      cancelAnimationFrame(searchFrame);
      searchFrame = requestAnimationFrame(() => searchFor(input.value));
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        searchFor(input.value);
      }
    });
    box.append(icon(15, "M7 12.25a5.25 5.25 0 1 0 0-10.5 5.25 5.25 0 0 0 0 10.5zM10.9 10.9l3.6 3.6"), input);
    bar.appendChild(box);
    document.body.appendChild(bar);
    holdSearchFocus(input);
  }

  function chrome() {
    if (!cropped) return;
    closeButton();
    searchBox();
    const main = findMain();
    if (main) stickyHeaders(main);
  }

  function removeChrome() {
    document.getElementById("st-close")?.remove();
    document.getElementById("st-find")?.remove();
    document.documentElement.classList.remove("st-searching");
  }

  let scheduled = false;
  function schedule() {
    if (scheduled || !cropped) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (!cropped) return;
      apply();
      chrome();
    });
  }
  const observer = new MutationObserver(schedule);

  let stuckScheduled = false;
  document.addEventListener("scroll", () => {
    if (stuckScheduled || !cropped) return;
    stuckScheduled = true;
    requestAnimationFrame(() => {
      stuckScheduled = false;
      const main = cropped && findMain();
      if (main) stuckBars(main);
    });
  }, { capture: true, passive: true });

  // The scale the client draws at (its monitor's, times Spotify's own
  // zoom) places the window: the band above the page is 64 CSS px. A change
  // while cropped (Strata's window moved to another monitor, the page
  // zoomed) is reported, for Strata to place it again.
  function watchScale() {
    matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        if (cropped) signal("dpr", { dpr: devicePixelRatio });
        watchScale();
      },
      { once: true },
    );
  }
  watchScale();

  // The sidebar's state: collapsed to its icon strip, open, or expanded
  // over the main view. While cropped it is kept open, so the library panel
  // only has to show it, and the layout the user saved (the sidebar's state
  // and widths, the right panel's width) is left as it was: those writes are
  // dropped until the user's own input in Spotify's window, shown to them
  // as itself. This is Strata's own hidden client: its window is resized and
  // reparented for the panel (Spotify then fits its widths to it and saves
  // them: the right panel went from 336 to 280), and comes back to the user
  // at another size. Before the crop ends the sidebar is collapsed back if
  // Strata opened it (`collapseTarget`).
  const sidebarWidth = () => parseFloat(sidebar()?.style.getPropertyValue("--left-sidebar-width") || "NaN");
  const collapsed = () => sidebarWidth() < 100;
  const sidebarButton = (label) => sidebar()?.querySelector(`button[aria-label="${label}"]`); // (English)
  const LAYOUT = /:(left-sidebar-[a-z-]+|ylx-(default|expanded)-state-nav-bar-width|panel-width)$/;
  let userLayout = false;
  let restoring = false;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key, value) {
    if (!restoring && (cropped || !userLayout) && LAYOUT.test(String(key))) return;
    return setItem.call(this, key, value);
  };
  // The sidebar state the user saved: "1" is collapsed (seen 2026-11-12;
  // "0" open). Spotify's own toggle goes by this saved value, not by what is
  // on screen.
  const STATE_KEY = /:left-sidebar-state$/;
  const COLLAPSED = "1";
  const stateKey = () => Object.keys(localStorage).find((k) => STATE_KEY.test(k));
  const savedCollapsed = () => {
    const k = stateKey();
    return !!k && localStorage.getItem(k) === COLLAPSED;
  };
  for (const type of ["pointerdown", "keydown"]) {
    window.addEventListener(type, (e) => e.isTrusted && !cropped && (userLayout = true), true);
  }
  function openSidebar() {
    if (collapsed()) sidebarButton("Open Your Library")?.click();
  }

  /** Where desktop_view.rs is to click to collapse the sidebar back before
   *  the crop ends (Spotify takes that only from real input, not from a
   *  click made in script), or null when there is nothing to do. The
   *  library is laid out for it, in the hidden panel. */
  function collapseTarget() {
    const h = clientHistory();
    if (!cropped || !savedCollapsed() || collapsed() || !h) return null;
    holdLibrary = false;
    pressed = null;
    libraryAt = h.index;
    pageOverLibrary = false;
    document.documentElement.classList.add("st-restoring");
    apply();
    const b = sidebarButton("Minimize Your Library") || sidebarButton("Collapse Your Library");
    const r = b && b.getBoundingClientRect();
    if (!r || r.width === 0) return null;
    // Spotify's toggle reads the saved state: in step with the screen (open)
    // for the click, which then saves "collapsed" itself.
    restoring = true;
    setItem.call(localStorage, stateKey(), "0");
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }
  /** Resolves once the sidebar has taken the click (`collapseTarget`); the
   *  saved state is the user's again either way. */
  const collapseSettled = (maxMs) =>
    until(() => collapsed(), maxMs).then((ok) => {
      const k = stateKey();
      if (k) setItem.call(localStorage, k, COLLAPSED);
      restoring = false;
      return ok;
    });

  function crop(on) {
    if (on === cropped) return;
    cropped = on;
    addStyle();
    document.documentElement.classList.toggle("st-embed", on);
    if (on) {
      openSidebar();
      apply();
      chrome();
      observer.observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ["class", "style"] });
    } else {
      preloadToken++; // a preload under way stops: the client is the user's
      libraryAt = null;
      pageOverLibrary = false;
      holdLibrary = false;
      pressed = null;
      cancelAnimationFrame(searchFrame);
      observer.disconnect();
      unmark();
      removeChrome();
      document.documentElement.classList.remove("st-restoring");
      restoring = false;
      userLayout = false;
    }
  }

  // --- input -------------------------------------------------------------

  const TYPING = 'input, textarea, [contenteditable=""], [contenteditable="true"]';
  const POPUP = 'dialog[open], [role="menu"], [role="listbox"], [role="dialog"][aria-modal="true"], [role="alertdialog"]';
  const closest = (t, sel) => (t && typeof t.closest === "function" ? t.closest(sel) : null);
  const block = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const popupOpen = () => [...document.querySelectorAll(POPUP)].some((el) => el.checkVisibility() && floats(el, document.body));

  window.addEventListener("keydown", (e) => {
    if (!cropped) return;
    const typing = !!closest(e.target, TYPING);
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
      block(e);
      if (!e.repeat) signal("search");
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      block(e);
      if (e.repeat) return;
      move(e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (e.key === "Escape" && (!typing || e.target?.id === "st-find-input")) {
      if (popupOpen()) return;
      block(e);
      signal("close");
    }
  }, true);

  // The mouse's back/forward buttons, where they arrive as DOM events (the
  // client's own handling of them goes through the bounded router).
  window.addEventListener("mouseup", (e) => {
    if (!cropped || (e.button !== 3 && e.button !== 4)) return;
    block(e);
    move(e.button === 3 ? -1 : 1);
  }, true);
  for (const type of ["mousedown", "auxclick", "pointerup", "pointerdown"]) {
    window.addEventListener(type, (e) => cropped && (e.button === 3 || e.button === 4) && block(e), true);
  }

  // Playback is the client's own; a start returns Strata to its canvas, a
  // resume (Strata tells them apart) leaves the page open. Signalled with
  // the page and the row's track, after the click is handled, so it always
  // lands. (A control reading "Pause" stops; one in the now-playing bar
  // isn't on screen.)
  const ROW = '[data-testid="tracklist-row"]';
  const PLAY = [
    '[data-testid="play-button"]',
    `${ROW} [role="gridcell"][aria-colindex="1"] button`,
    'button[aria-label="Play"]', // (English)
    'button[aria-label^="Play "]', // (English)
  ].join(",");
  const startsPlay = (btn) =>
    !btn.matches('[data-testid="pause-button"]') && !/^Pause\b/.test(btn.getAttribute("aria-label") || "");
  function played(target) {
    if (inLibrary()) return void setTimeout(() => signal("played", { library: true }), 0);
    const row = closest(target, ROW);
    const uri = row ? fiberUri(row, 20, /^spotify:(track|episode):[A-Za-z0-9]{1,64}$/) : null;
    const at = path();
    setTimeout(() => signal("played", { path: at, row: !!row, uri }), 0);
  }
  const rowItself = (t) => !!closest(t, ROW) && !closest(t, "button, a");
  window.addEventListener("click", (e) => {
    if (!cropped) return;
    const btn = closest(e.target, PLAY);
    if (btn && startsPlay(btn)) played(btn);
  }, true);
  window.addEventListener("dblclick", (e) => {
    if (cropped && rowItself(e.target)) played(e.target);
  }, true);
  window.addEventListener("keydown", (e) => {
    if (cropped && e.key === "Enter" && !e.repeat && rowItself(e.target)) played(e.target);
  }, true);

  // A press on a library item opens it then, under the library still on
  // screen: Spotify opens an item on the click (the release), and its page
  // takes 100 to 170 ms to draw, so a press held ~90 ms would otherwise put
  // the page 250 to 300 ms after it (measured 2026-11-12). The item's own
  // click handler runs at the press (Spotify chooses what it opens); the
  // page shows at the release, and the real click is swallowed. A drag (the
  // library's items are draggable) or a cancelled press goes back to the
  // library. DJ starts playing on its click, so it is left to the click.
  const LIB_ROW = `${SIDEBAR} [role="row"]`;
  const DJ = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";
  let pressed = null; // { row, x, y, index, released }
  let synthetic = false;
  const rowUri = (row) => fiberUri(row, 12, /^spotify:/);
  const dj = (row) => rowUri(row) === DJ;
  /** An item activated in the library that is the page already under it
   *  (see `pageOverLibrary`). */
  function openedInPlace(row) {
    if (!inLibrary()) return;
    const uri = rowUri(row);
    const page = document.querySelector('.main-view-container [data-testid$="-page"]');
    const under = page && (page.getAttribute("data-test-uri") || fiberUri(page, 14, /^spotify:/));
    if (!uri || uri.includes(":folder:") || uri !== under) return;
    pageOverLibrary = true;
    if (cropped) {
      apply();
      chrome();
    }
  }
  // The second click of a double-click (Spotify's "play" on a library item)
  // would land on what the first one opened, or on the library still held:
  // presses there, that soon after, are dropped.
  let doubleGuard = null; // { x, y, until }
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"]) {
    window.addEventListener(type, (e) => {
      const g = doubleGuard;
      if (g && performance.now() < g.until && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 10) block(e);
    }, true);
  }
  function letGo(back) {
    const p = pressed;
    if (!p) {
      holdLibrary = false;
      return;
    }
    if (back) {
      pressed = null;
      holdLibrary = false;
      const h = clientHistory();
      if (h && h.index > p.index) {
        h.go(p.index - h.index);
        top = p.index; // an item only dragged is no "forward"
      }
      if (cropped) apply();
      return;
    }
    openedInPlace(p.row);
    const step = { target: path(), from: p.from, before: p.before, beforeUri: p.beforeUri };
    const show = () => {
      if (pressed && pressed !== p) return; // a newer press holds the library now
      holdLibrary = false;
      if (cropped) {
        apply();
        chrome();
      }
    };
    if (pageOverLibrary || samePath(step.target, step.from)) return show();
    doubleGuard = { x: p.x, y: p.y, until: performance.now() + 500 };
    // The library stays until the page opened is drawn (never the page
    // under it, nor Spotify's loading page), at most a second.
    until(() => drawn(step), 1000).then(show);
  }
  window.addEventListener("pointerdown", (e) => {
    if (!cropped || !inLibrary() || e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    const row = closest(e.target, LIB_ROW);
    if (!row || closest(e.target, "button, a, input") || dj(row)) return;
    const target = row.querySelector('[role="button"]');
    const h = clientHistory();
    if (!target || !h) return;
    const before = pageEl();
    pressed = { row, x: e.clientX, y: e.clientY, index: h.index, released: false, from: path(), before, beforeUri: pageUri(before) };
    holdLibrary = true;
    synthetic = true;
    try {
      target.click();
    } finally {
      synthetic = false;
    }
  }, true);
  window.addEventListener("pointermove", (e) => {
    if (pressed && !pressed.released && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) > 5) letGo(true);
  }, true);
  window.addEventListener("pointercancel", () => pressed && !pressed.released && letGo(true), true);
  window.addEventListener("dragstart", () => pressed && letGo(true), true);
  window.addEventListener("pointerup", () => {
    const p = pressed;
    if (!p || p.released) return;
    p.released = true;
    letGo(false);
    // The click this release makes follows at once; a stale record goes
    // (not a newer press's).
    setTimeout(() => pressed === p && (pressed = null), 500);
  }, true);
  window.addEventListener("click", (e) => {
    if (synthetic || !pressed || !pressed.released) return;
    if (pressed.row.contains(e.target)) block(e);
    pressed = null;
  }, true);
  // DJ in the library starts playing on its click, and on Enter.
  window.addEventListener("click", (e) => {
    if (synthetic || !cropped || !inLibrary()) return;
    const row = closest(e.target, LIB_ROW);
    if (row && !closest(e.target, "button") && dj(row)) played(row);
  }, true);
  window.addEventListener("keydown", (e) => {
    if (!cropped || !inLibrary() || e.key !== "Enter" || e.repeat || closest(e.target, "button, a, input")) return;
    const row = closest(e.target, LIB_ROW);
    if (!row) return;
    if (dj(row)) played(row);
    // Spotify opens the item from its own handler, after this one.
    else setTimeout(() => openedInPlace(row), 0);
  }, true);

  // --- routing --------------------------------------------------------------

  let preloadToken = 0;

  /** The page the last `open` routed to, and the page it routed from: what
   *  `ready` waits on. */
  let opened = null;

  const PAGE_TESTID = { album: "album-page", artist: "artist-page", playlist: "playlist-page", liked: "playlist-page" };
  /** The main view's page (a "loading-page" while one loads); the search
   *  pages have none. */
  const pageEl = () => mainView()?.querySelector('[data-testid$="-page"]') ?? null;

  /** The first `uri` matching `pattern` among the React props of `el` and
   *  its first `levels` owners: where the client keeps a row's track and an
   *  album page's album (its rows carry no track links). */
  function fiberUri(el, levels, pattern) {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let f = key && el[key];
    for (let i = 0; f && i < levels; i++, f = f.return) {
      const p = f.memoizedProps;
      if (!p) continue;
      for (const v of [p.uri, p.entityUri, p.item && p.item.uri]) if (typeof v === "string" && pattern.test(v)) return v;
    }
    return null;
  }

  /** The Spotify URI a page is of: its container's `data-test-uri` (artist,
   *  playlist), else its props (album). Liked Songs has none of its own. */
  const PAGE_URI = /^spotify:(album|artist|playlist):[A-Za-z0-9]+$/;
  function pageUri(el) {
    if (!el) return null;
    const attr = el.getAttribute("data-test-uri");
    return attr && PAGE_URI.test(attr) ? attr : fiberUri(el, 8, PAGE_URI);
  }

  /** The URI the page at `target` is of. */
  const uriOf = (target) => {
    const m = /^\/(album|artist|playlist)\/([A-Za-z0-9]+)$/.exec(target);
    return m ? `spotify:${m[1]}:${m[2]}` : null;
  };

  /** A page with its content: an artist page is mounted before its data
   *  arrives, empty. */
  const filled = (el) => !!el.querySelector(`${ROW}, h1, img[src]`);

  /** A route under way: to `target`, from the page shown before. */
  function routeFrom(target) {
    const before = pageEl();
    return { target, from: path(), before, beforeUri: pageUri(before) };
  }

  /** Route to `path` (a push, or a replace), or stay if the client is there;
   *  either way the page shown is now the one Strata opened, where bounded
   *  back and forward stop. Ends a preload under way. */
  function open(target, replace) {
    preloadToken++;
    const h = clientHistory();
    if (h && target === "library") {
      // No route: the library is the sidebar, over whatever page is current.
      openSidebar();
      libraryAt = home = top = h.index;
      pageOverLibrary = false;
      opened = { library: true, target };
      holdLibrary = false;
      pressed = null;
      if (cropped) {
        apply();
        chrome();
      }
      return { ok: true, from: path(), path: "library", dpr: devicePixelRatio };
    }
    if (!h || typeof target !== "string" || !PAGE.test(target)) return { ok: false, path: path() };
    const from = h.location.pathname;
    opened = routeFrom(target);
    libraryAt = null;
    pageOverLibrary = false;
    holdLibrary = false;
    pressed = null;
    if (!samePath(from, target)) {
      if (replace) h.replace(target);
      else h.push(target);
    }
    home = top = h.index;
    if (kindOf(target) === "search") {
      const input = document.getElementById("st-find-input");
      if (input) {
        input.value = pathQuery(target);
        holdSearchFocus(input);
      }
    }
    return { ok: true, from, path: h.location.pathname, dpr: devicePixelRatio };
  }

  /** Whether the page route `o` went to is drawn: its own content, not the
   *  page it routed from. A search page needs only its search box (its
   *  results follow the typing); the others their page, of their own URI
   *  where it has one, with content. */
  function drawn(o) {
    if (o.library) {
      const sb = inLibrary() && !collapsed() && sidebar();
      return !!sb && sb.checkVisibility() && sb.getBoundingClientRect().width > innerWidth / 2 &&
        !!sb.querySelector('[role="row"], [role="listbox"]');
    }
    if (!samePath(path(), o.target)) return false;
    const moved = !samePath(o.from, o.target);
    const kind = kindOf(o.target);
    if (kind === "search") return !!document.getElementById("st-find") && !(moved && o.before && o.before.isConnected);
    if (!PAGE_TESTID[kind]) {
      // A page Strata doesn't open itself (a show, a profile, from the
      // library): its own page, other than the one before, with content.
      const el = pageEl();
      return !!el && el !== o.before && el.getAttribute("data-testid") !== "loading-page" && filled(el);
    }
    const el = mainView()?.querySelector(`[data-testid="${PAGE_TESTID[kind]}"]`);
    if (!el || !filled(el)) return false;
    const uri = pageUri(el);
    if (kind !== "liked" && uri) return uri === uriOf(o.target);
    return !moved || el !== o.before || uri !== o.beforeUri;
  }

  /** Resolves once the page the last `open` routed to is drawn and a frame
   *  has gone out with it, or after `maxMs` (Spotify's own loading page, on
   *  a slow network): Strata reveals the window then, so the first frame the
   *  user sees is the page asked for. `stale`: a later `open` came. `dpr`:
   *  the scale the client draws at now. */
  function ready(maxMs) {
    const o = opened;
    const t0 = performance.now();
    if (!o) return Promise.resolve({ drawn: false, stale: false, ms: 0 });
    return until(() => o !== opened || drawn(o), maxMs).then(
      (ok) =>
        new Promise((resolve) => {
          const done = () =>
            resolve({ drawn: ok && o === opened, stale: o !== opened, ms: Math.round(performance.now() - t0), dpr: devicePixelRatio });
          // A hidden page runs no frames; there is nothing to wait for.
          if (document.visibilityState === "hidden") done();
          else requestAnimationFrame(() => setTimeout(done, 0));
        }),
    );
  }

  /** Resolves once `test()` holds (re-tested on every DOM change) or after
   *  `maxMs`. Mutation-driven: the hidden client's timers are throttled. */
  function until(test, maxMs) {
    return new Promise((resolve) => {
      if (test()) return resolve(true);
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        mo.disconnect();
        clearTimeout(timer);
        resolve(ok);
      };
      const mo = new MutationObserver(() => test() && finish(true));
      mo.observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ["src", "data-test-uri"] });
      const timer = setTimeout(() => finish(test()), maxMs);
    });
  }

  /** Visit `paths` in turn (replacing the entry: a preload adds nothing to
   *  the client's history), waiting for each page to be drawn, and rest on
   *  the last. A newer preload or any `open` ends it. */
  async function preload(paths) {
    const token = ++preloadToken;
    const live = () => token === preloadToken;
    const h0 = clientHistory();
    if (h0 && Array.isArray(paths) && paths.length === 1 && paths[0] === "library") {
      // Warming the library: the panel's crop on it, so a show only reveals.
      openSidebar();
      libraryAt = h0.index;
      pageOverLibrary = false;
      apply();
      return true;
    }
    libraryAt = null;
    pageOverLibrary = false;
    holdLibrary = false;
    pressed = null;
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && PAGE.test(p))) return false;
    for (const target of paths) {
      const h = clientHistory();
      if (!live() || !h) return false;
      if (samePath(h.location.pathname, target)) continue;
      const step = routeFrom(target);
      h.replace(target);
      await until(() => !live() || drawn(step), 10000);
    }
    return live();
  }

  /** Close what the page has open over it (menus, dialogs): the panel
   *  closed under them, and they would be there when it opens again. */
  function dismiss() {
    for (const d of document.querySelectorAll("dialog[open]")) {
      try {
        d.close();
      } catch {}
    }
    for (const el of document.querySelectorAll(POPUP)) {
      if (!el.isConnected || !el.checkVisibility() || !floats(el, document.body)) continue;
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, cancelable: true }));
    }
  }

  window.__strataDesk = {
    open,
    ready,
    preload,
    crop,
    dismiss,
    /** For desktop_view.rs: where the client is and what scale it draws at. */
    collapseTarget,
    collapseSettled,
    state: () => ({ path: path(), index: clientHistory()?.index ?? null, cropped, dpr: devicePixelRatio, depth: depth(), library: inLibrary() }),
  };
})();
