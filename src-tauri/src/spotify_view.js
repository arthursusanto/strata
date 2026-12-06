// Injected at document-start into the embedded open.spotify.com page view
// (see spotify_view.rs).
//
// The crop hides every sibling of the main view's ancestor chain rather than
// naming Spotify's shell classes (they get renamed).
//
// The page must never start playback itself — a play here would hand the
// session to Spotify's own web-player device.
//
// The page can't call Strata (the ACL rejects commands from a remote origin),
// so messages go out as navigations to the reserved host strata.invalid, which
// the Rust side always denies and reads (`parse_signal`).
//
// Selectors prefer data-testid. Where Spotify gives a control no test id, the
// fallback reads its aria-label, which is English-only — each such use is
// marked "(English)".

(() => {
  if (window.__strataSpotifyView) return;
  window.__strataSpotifyView = true;

  const CROP_HOST = "open.spotify.com";
  const cropping = () => location.hostname === CROP_HOST;

  const CSS = `
/* Veil: the page stays blank (the webview is transparent, so Strata's own
   page card shows through) while the crop lands or a route swaps, so neither
   the full Spotify chrome nor the previous page ever flashes. */
html.st-boot body { visibility: hidden !important; }
html.st-boot .st-keep { visibility: visible !important; }
.st-spin {
  position: fixed; left: 50%; top: 50%;
  width: 24px; height: 24px; margin: -12px 0 0 -12px;
  border-radius: 50%;
  border: 2px solid rgba(255, 255, 255, 0.16);
  border-top-color: rgba(255, 255, 255, 0.7);
  z-index: 2147483500; pointer-events: none;
}
/* Transparent, both: a background on body alone would propagate to the
   canvas, which no clip can round. */
html.st-crop, html.st-crop body {
  height: 100% !important; min-height: 0 !important;
  margin: 0 !important; padding: 0 !important;
  background: transparent !important;
}
/* A child webview is a native rectangle — it can't have rounded corners of
   its own. Its background is transparent (spotify_view.rs), so the page
   rounds itself: everything in body, fixed layers and Spotify's portalled
   menus included, is masked to the frame's page radius, and past the curve
   Strata's glass frame shows through. 6px in window px, the same as the
   frame's --sp-page-r (spotify-view.css); the webview isn't zoomed, so its
   CSS px are window px. A mask, not a rounded clip-path: Chromium applies a
   rounded clip to each composited layer on its own, and Spotify stacks a
   dark view under its bright header, so the curve's edge pixels came out
   darkened (seen natively); a mask flattens the page first and antialiases
   the curve once. (The second selector outweighs .st-pass below.) */
html.st-crop body, html.st-crop body.st-pass {
  border-radius: 6px !important;
  -webkit-mask-image: linear-gradient(#000, #000) !important;
  mask-image: linear-gradient(#000, #000) !important;
}
html.st-crop .st-hide { display: none !important; }
html.st-crop .st-pass {
  display: block !important;
  position: relative !important;
  inset: auto !important;
  width: 100% !important; height: 100% !important;
  min-width: 0 !important; min-height: 0 !important;
  max-width: none !important; max-height: none !important;
  margin: 0 !important; padding: 0 !important;
  border: 0 !important; border-radius: 0 !important;
  gap: 0 !important;
  grid-template: none !important;
  grid-template-areas: none !important;
  overflow: hidden !important;
  /* Nothing on the chain may become a containing block for the page's fixed
     layers (Spotify's menus, the toast, the sign-in bar) or clip them; the
     one clip is body's rounded mask above. */
  transform: none !important;
  filter: none !important;
  contain: none !important;
  clip-path: none !important;
  will-change: auto !important;
}
/* The crop root keeps its own display mode — it lays its scroll node out.
   It starts below our own bars, never under them, so nothing at the top of
   the main view (search's filter chips, say) is covered or loses its clicks:
   the signed-out notice (--st-bar) and the search box's band (--st-find). */
html.st-crop { --st-bar: 0px; --st-find: 0px; }
html.st-crop.st-signed-out { --st-bar: 44px; }
html.st-crop.st-searching { --st-find: 56px; }
html.st-crop .st-main {
  position: relative !important;
  grid-area: auto !important;
  top: calc(var(--st-bar) + var(--st-find)) !important;
  width: 100% !important;
  height: calc(100% - var(--st-bar) - var(--st-find)) !important;
  min-width: 0 !important; min-height: 0 !important;
  margin: 0 !important; padding: 0 !important;
  border-radius: 0 !important;
}
/* The panel's close button, floating over the page's top right — the only
   control the panel has (the window's own are hidden while it is open, so
   there is no other ✕ to mistake it for). Strata's liquid glass in
   miniature: a translucent disc that blurs and saturates what scrolls
   beneath it, a specular top rim and a soft inner edge. It sits
   in the gutter right of Spotify's rows: their hover-only "More options"
   button ends 36px from the edge (42px from a 1000px page up) and the
   scrollbar takes the last 8px (measured 2026-10-25), so a 28px disc 8px in
   overlaps neither, whichever row scrolls beneath it. On the search page it
   is centred in the search box's band. Topmost, and kept through the load
   veil, so the page can always be closed. */
.st-close {
  position: fixed; top: calc(var(--st-bar, 0px) + 14px); right: 8px;
  z-index: 2147483600;
  box-sizing: border-box; width: 28px; height: 28px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: 0; border-radius: 50%; cursor: pointer;
  color: rgba(255, 255, 255, 0.92);
  background: rgba(30, 32, 38, 0.42);
  -webkit-backdrop-filter: blur(14px) saturate(1.8);
  backdrop-filter: blur(14px) saturate(1.8);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.34),
    inset 0 0 0 1px rgba(255, 255, 255, 0.14),
    inset 0 -7px 12px -9px rgba(255, 255, 255, 0.3),
    0 4px 14px rgba(0, 0, 0, 0.38);
}
.st-close:hover { background: rgba(62, 64, 72, 0.55); color: #fff; }
.st-close:focus-visible { outline: 2px solid rgba(255, 255, 255, 0.85); outline-offset: 2px; }
.st-close svg { display: block; pointer-events: none; }

/* The search page's search box, in a band above the results (the main view
   starts below it), leaving the close button its corner. */
.st-find {
  position: fixed; left: 0; right: 0; top: var(--st-bar);
  height: 56px; box-sizing: border-box;
  z-index: 2147483300;
  display: flex; align-items: center;
  padding: 0 48px 0 16px;
}
.st-find__box {
  flex: 1; min-width: 0; height: 36px; box-sizing: border-box;
  display: flex; align-items: center; gap: 10px;
  padding: 0 14px;
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.6);
  cursor: text;
}
.st-find__box:focus-within {
  background: rgba(255, 255, 255, 0.11);
  border-color: rgba(255, 255, 255, 0.45);
}
.st-find__input {
  flex: 1; min-width: 0;
  background: none; border: 0; outline: none; padding: 0; margin: 0;
  color: #fff;
  font-family: inherit; font-size: 14px; font-weight: 500; line-height: 1.2;
}
.st-find__input::placeholder { color: rgba(255, 255, 255, 0.5); }
.st-find__input::-webkit-search-cancel-button { display: none; }

.st-toast {
  position: fixed; left: 50%; bottom: 22px;
  transform: translateX(-50%);
  z-index: 2147483500; pointer-events: none;
  padding: 9px 15px; border-radius: 999px;
  background: rgba(16, 16, 20, 0.94);
  border: 1px solid rgba(255, 255, 255, 0.14);
  color: rgba(255, 255, 255, 0.92);
  font: 500 12.5px/1 system-ui, sans-serif;
  letter-spacing: 0.01em;
}
/* The signed-out bar sits above the page, not over it: the page starts below
   it, so nothing at the top of the main view (search's filter chips, say) is
   covered or loses its clicks to the bar. */
.st-signin {
  position: fixed; left: 0; right: 0; top: 0;
  height: 44px; box-sizing: border-box;
  z-index: 2147483400;
  display: flex; align-items: center; justify-content: center; gap: 12px;
  padding: 0 14px;
  background: rgba(16, 16, 20, 0.96);
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  color: rgba(255, 255, 255, 0.78);
  font: 500 12.5px/1.35 system-ui, sans-serif;
}
.st-signin button {
  border: 0; border-radius: 999px; cursor: pointer;
  padding: 6px 13px;
  background: #1ed760; color: #06130a;
  font: 600 12.5px/1 system-ui, sans-serif;
}
/* The album page's Plays column (playsColumn): laid out like the Plays cells
   of an artist's Popular list; its text takes Spotify's own type classes. */
html.st-crop .st-plays { display: flex; align-items: center; min-width: 0; }
html.st-crop .st-plays > * { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* Bars that stick below Spotify's (cropped-away) top bar stick to the top of
   the page instead: stickyHeaders. A tracklist header's wrapper (role
   presentation) has a hover-only "Change visible columns" button of its
   own, which would sit under the close button up there: it ends 25px from
   the edge, the close button starts 36px in. 16px left, it ends where every
   row's "More options" button ends, the gutter the close button was fitted
   to (measured 2026-11-02). */
html.st-crop .st-stick { top: 0 !important; }
html.st-crop .st-stick[role="presentation"] > button { margin-right: 16px !important; }
`;

  function addStyle() {
    const root = document.documentElement;
    if (!root) return false;
    if (!document.getElementById("st-style")) {
      const style = document.createElement("style");
      style.id = "st-style";
      style.textContent = CSS;
      (document.head || root).appendChild(style);
    }
    return true;
  }

  // The crop root is the *middle panel container*, not `<main>`: the artist
  // hero image lives in a sibling layer of the scroll node (`.before-scroll-
  // node`), so cropping to `<main>` alone drops the header photo.
  const ROOT_SELECTORS = ['.main-view-container', '#main-view', '[data-testid="main"]'];

  const FLOATING_SELECTOR = '[role="menu"], [role="dialog"], [role="tooltip"], [role="listbox"]';

  function findMain() {
    for (const sel of ROOT_SELECTORS) {
      const el = document.querySelector(sel);
      if (el) return el;
    }
    return document.querySelector("main");
  }

  let marked = new Set();

  function apply() {
    const main = findMain();
    if (!main || !document.body || !document.body.contains(main)) return false;

    const chain = new Set();
    for (let n = main; n; n = n.parentElement) chain.add(n);

    const next = new Set();
    // Idempotent on purpose: classList.add queues a mutation record even when
    // the token is already there, and this runs from a MutationObserver — a
    // redundant write would schedule the next pass, forever.
    const mark = (el, cls) => {
      if (!el.classList.contains(cls)) el.classList.add(cls);
      next.add(el);
    };

    mark(main, "st-main");
    for (const n of chain) {
      if (n === main) continue;
      mark(n, "st-pass");
      for (const child of n.children) {
        if (chain.has(child)) continue;
        if (child.classList.contains("st-keep")) continue;
        const tag = child.tagName;
        if (tag === "HEAD" || tag === "SCRIPT" || tag === "STYLE" || tag === "LINK") continue;
        // Spotify portals its menus, dialogs and tooltips to body level —
        // siblings of the chain, so blanket hiding would swallow them a frame
        // after they open.
        if (child.querySelector(FLOATING_SELECTOR) || child.matches(FLOATING_SELECTOR)) continue;
        mark(child, "st-hide");
      }
    }

    for (const el of marked) {
      if (!next.has(el)) el.classList.remove("st-hide", "st-pass", "st-main");
    }
    marked = next;
    return true;
  }

  let scheduled = false;
  function schedule() {
    if (scheduled || !cropping()) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      apply();
      chrome();
    });
  }

  /** Idempotent, like `apply`: it runs from the MutationObserver. */
  function chrome() {
    signinNotice();
    searchBox();
    closeButton();
    playsColumn();
    stickyHeaders();
  }

  // What Spotify makes stick below its top bar sticks that bar's height down
  // the page: a tracklist's column header (# · Title · …), whose wrapper says
  // so inline, and the discography's sort bar, from a stylesheet. Only at
  // exactly the bar's height: a header that sticks below a bar the crop keeps
  // (search's filter chips, 48px) stays put.

  /** Spotify's top bar, which the crop hides (measured 2026-11-02). */
  const TOP_BAR = "64px";

  function stickyHeaders() {
    const main = findMain();
    if (!main) return;
    for (const head of main.querySelectorAll('[role="grid"] [role="row"][aria-rowindex="1"]')) {
      const grid = head.closest('[role="grid"]');
      for (let n = head; n && n !== grid; n = n.parentElement) {
        if (n.classList.contains("st-stick") || getComputedStyle(n).position === "sticky") {
          // Its own value, inline: the class overrides the computed one.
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
    const y = r.top + parseFloat(TOP_BAR) + 2;
    for (const x of [r.left + 40, r.left + r.width / 2, r.right - 60]) {
      for (const el of document.elementsFromPoint(x, y)) {
        if (el === main || !main.contains(el) || el.classList.contains("st-stick")) continue;
        const cs = getComputedStyle(el);
        if (cs.position === "sticky" && cs.top === TOP_BAR) el.classList.add("st-stick");
      }
    }
  }

  let stickyScheduled = false;
  document.addEventListener(
    "scroll",
    () => {
      if (stickyScheduled || !cropping()) return;
      stickyScheduled = true;
      requestAnimationFrame(() => {
        stickyScheduled = false;
        const main = findMain();
        if (main) stuckBars(main);
      });
    },
    { capture: true, passive: true },
  );

  let veilToken = 0;
  function veil(ready, maxMs) {
    const token = ++veilToken;
    const root = document.documentElement;
    root.classList.add("st-boot");
    let spinner = null;
    const started = performance.now();
    const tick = (now) => {
      if (token !== veilToken) {
        spinner?.remove();
        return;
      }
      if (ready() || now - started > maxMs) {
        spinner?.remove();
        root.classList.remove("st-boot");
        return;
      }
      if (!spinner && document.body) {
        spinner = document.createElement("div");
        spinner.className = "st-spin st-keep";
        document.body.appendChild(spinner);
      }
      if (spinner) spinner.style.transform = `rotate(${((now / 1000) % 1) * 360}deg)`;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // Play counts and the user's own library only render for a logged-in
  // session, and the crop hides Spotify's own login button.
  function signinNotice() {
    const loginBtn = document.querySelector('[data-testid="login-button"]');
    const existing = document.getElementById("st-signin");
    // Idempotent, like `apply`: this runs from the MutationObserver, which
    // also watches the root's class.
    const root = document.documentElement;
    if (root.classList.contains("st-signed-out") !== !!loginBtn) {
      root.classList.toggle("st-signed-out", !!loginBtn);
    }
    if (!loginBtn) {
      existing?.remove();
      return;
    }
    if (existing) return;
    const bar = document.createElement("div");
    bar.id = "st-signin";
    bar.className = "st-signin st-keep";
    const label = document.createElement("span");
    label.textContent = "Signed out — play counts and your library are hidden.";
    const btn = document.createElement("button");
    btn.textContent = "Log in to Spotify";
    btn.addEventListener("click", () => {
      const real = document.querySelector('[data-testid="login-button"]');
      if (real) real.click();
      else location.href =
        "https://accounts.spotify.com/login?continue=" + encodeURIComponent(location.href);
    });
    bar.append(label, btn);
    document.body.appendChild(bar);
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  function icon(size, d) {
    const svg = document.createElementNS(SVG_NS, "svg");
    for (const [k, v] of Object.entries({
      viewBox: "0 0 16 16", width: size, height: size, fill: "none",
      stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "aria-hidden": "true",
    })) svg.setAttribute(k, v);
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }

  /** On the login pages too, which the panel otherwise has no way out of but ESC. */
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

  const SEARCH_DEBOUNCE_MS = 250;
  /** spotify_view.rs MAX_QUERY_CHARS. */
  const MAX_QUERY = 200;
  let searchTimer = 0;

  // Spotify moves the keyboard to its <main> after every route change (for
  // screen readers) — including the searches the box itself runs, so the
  // next keystroke would land in the page instead (and Space would play).
  // Seen in WebView2 only: a headless page has no focus to move.
  const SEARCH_HOLD_MS = 4000;
  let holdUntil = 0;
  function holdSearchFocus(input) {
    input.focus({ preventScroll: true });
    holdUntil = performance.now() + SEARCH_HOLD_MS;
  }
  document.addEventListener(
    "focusin",
    (e) => {
      const input = document.getElementById("st-find-input");
      if (input && e.target !== input && performance.now() < holdUntil) input.focus({ preventScroll: true });
    },
    true,
  );
  window.addEventListener("pointerdown", () => (holdUntil = 0), true);
  window.addEventListener("keydown", (e) => e.key === "Tab" && (holdUntil = 0), true);

  function pathQuery(path) {
    const m = /^\/search\/([^/]+)/.exec(path.replace(/^\/intl-[a-z-]+(?=\/)/i, ""));
    if (!m) return "";
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return "";
    }
  }

  /** spotify_view.rs `search_path`: no path can hold a dot-segment. */
  const searchPath = (q) => (q === "" || q === "." || q === ".." ? "/search" : `/search/${enc(q)}`);

  function searchFor(raw) {
    clearTimeout(searchTimer);
    const q = raw.trim().slice(0, MAX_QUERY);
    if (q === pathQuery(location.pathname)) return;
    const input = document.getElementById("st-find-input");
    if (input && document.activeElement === input) holdSearchFocus(input);
    navigateTo(searchPath(q), true);
    signal(`query?q=${enc(q)}`);
  }

  function searchBox() {
    const root = document.documentElement;
    const searching = cropping() && currentPage().kind === "search";
    if (root.classList.contains("st-searching") !== searching) root.classList.toggle("st-searching", searching);
    const existing = document.getElementById("st-find");
    if (!searching) {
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
    input.value = pathQuery(location.pathname);
    input.addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => searchFor(input.value), SEARCH_DEBOUNCE_MS);
    });
    input.addEventListener("keydown", (e) => {
      // The box's keys are its own: Spotify's shortcuts never see them.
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

  function showSearch(path) {
    const input = document.getElementById("st-find-input");
    if (!input) return;
    clearTimeout(searchTimer);
    input.value = pathQuery(path);
    holdSearchFocus(input);
  }

  /** The navigation is always denied host-side, so the page doesn't move —
   *  the attempt itself is the message (see spotify_view.rs). */
  function signal(path) {
    location.href = `https://strata.invalid/${path}`;
  }

  const enc = encodeURIComponent;
  const CONTEXT_KINDS = ["album", "playlist", "artist"];
  const playContext = (uri, track) =>
    signal(`play?context=${enc(uri)}` + (track ? `&track=${enc(track)}` : ""));
  const playTrack = (uri) => signal(`play?track=${enc(uri)}`);
  const playLiked = (track) => signal("play?liked=1" + (track ? `&track=${enc(track)}` : ""));
  const toggle = () => signal("toggle");

  let toastTimer = 0;
  function toast(text) {
    let el = document.getElementById("st-toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "st-toast";
      el.className = "st-toast st-keep";
      document.body.appendChild(el);
    }
    el.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), 1800);
  }

  const refuse = () => toast("This can't be played from here");

  /** Locale prefixes (`/intl-de/…`) are dropped. */
  function pathRef(path) {
    const p = path.replace(/^\/intl-[a-z-]+(?=\/)/i, "");
    const m = /^\/(album|playlist|artist|track|episode)\/([A-Za-z0-9]{1,64})\/?$/.exec(p);
    if (m) return { kind: m[1], uri: `spotify:${m[1]}:${m[2]}` };
    if (/^\/collection\/tracks\/?$/.test(p)) return { kind: "liked" };
    if (/^\/search(\/|$)/.test(p)) return { kind: "search" };
    return { kind: "other" };
  }

  function hrefRef(href) {
    if (!href) return null;
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    return url.hostname === CROP_HOST ? pathRef(url.pathname) : null;
  }

  const currentPage = () => pathRef(location.pathname);

  const ROW = '[data-testid="tracklist-row"]';
  const ROW_SELECTOR = `${ROW}, [role="row"]`;
  const CARD_SELECTOR = '[data-encore-id="card"], [data-testid="top-result-card"]';
  // A row's hover play button has no test id: it is the button in the row's
  // first grid cell (next to the track number or artwork). The aria-label
  // forms are the fallback (English).
  const ROW_PLAY = `${ROW} [role="gridcell"][aria-colindex="1"] button`;
  const PLAY_SELECTOR = [
    '[data-testid="play-button"]',
    '[data-testid="pause-button"]',
    '[data-testid="control-button-playpause"]',
    ROW_PLAY,
    'button[aria-label="Play"]',
    'button[aria-label^="Play "]',
    'button[aria-label="Pause"]',
    'button[aria-label^="Pause "]',
  ].join(",");
  // The action bar's shuffle toggle has no test id either (English).
  const SHUFFLE_SELECTOR = '[data-testid="action-bar"] button[aria-label*="shuffle" i]';
  const BLOCK_SELECTOR = `${PLAY_SELECTOR}, ${SHUFFLE_SELECTOR}`;
  const TYPING_SELECTOR = 'input, textarea, [contenteditable=""], [contenteditable="true"]';
  /** A row's own keyboard focus sits on its play button, which is one of these. */
  const INTERACTIVE_SELECTOR = [
    "a[href]",
    "button",
    "summary",
    ...["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "checkbox", "radio", "switch", "tab"]
      .map((role) => `[role="${role}"]`),
  ].join(",");
  /** The OneTrust cookie banner is a role=dialog too, but a non-modal one that
   *  can stay up for good — it must never hold ESC hostage. */
  const POPUP_SELECTOR = '[role="menu"], [role="listbox"], [role="dialog"][aria-modal="true"], [role="alertdialog"]';

  const closest = (target, selector) =>
    target && typeof target.closest === "function" ? target.closest(selector) : null;

  /** English, apart from the test id. */
  const isPause = (btn) =>
    btn.matches('[data-testid="pause-button"]') ||
    /^Pause\b/.test(btn.getAttribute("aria-label") || "");

  function rowUri(row) {
    for (const a of row.querySelectorAll('a[href*="/track/"], a[href*="/episode/"]')) {
      const ref = hrefRef(a.getAttribute("href"));
      if (ref && (ref.kind === "track" || ref.kind === "episode")) return ref.uri;
    }
    return null;
  }

  /** As opposed to the other grids a page can carry (a playlist's "Recommended", say). */
  function mainTracklist() {
    return (
      document.querySelector(
        '[data-testid="playlist-page"] [data-testid="playlist-tracklist"], ' +
          '[data-testid="album-page"] [data-testid="track-list"]',
      ) ||
      [...(findMain()?.querySelectorAll('[role="grid"]') ?? [])].find((g) => g.querySelector(ROW)) ||
      null
    );
  }

  // Spotify's pages fetch their data from its GraphQL endpoint ("pathfinder")
  // with fetch(). Watched, never changed: each reply is read from a clone,
  // taken before the page reads its own.
  const graphql = { inflight: 0 };
  const graphqlWaiters = new Set();
  const seenAt = new Map();
  const plays = new Map();
  const MAX_PLAYS = 5000;
  const MAX_SEEN = 500;
  const PATHFINDER = /^https:\/\/[a-z0-9.-]+\.spotify\.com\/pathfinder\//;

  /** Oldest first: a Map iterates in insertion order. */
  function cap(map, max) {
    for (const key of map.keys()) {
      if (map.size <= max) return;
      map.delete(key);
    }
  }

  function readGraphql(body) {
    const data = body && typeof body === "object" ? body.data : null;
    if (!data || typeof data !== "object") return;
    for (const key of ["albumUnion", "artistUnion"]) {
      const uri = data[key]?.uri;
      if (typeof uri === "string") {
        seenAt.delete(uri);
        seenAt.set(uri, performance.now());
      }
    }
    cap(seenAt, MAX_SEEN);
    const items = data.albumUnion?.tracksV2?.items;
    if (!Array.isArray(items)) return;
    for (const item of items) {
      const track = item?.track;
      if (!track || track.playcount == null) continue;
      // A relinked track's row links the track it was relinked to (seen on
      // remastered albums): the count goes under both.
      for (const uri of [track.uri, track.relinkingInformation?.linkedTrack?.uri]) {
        if (typeof uri !== "string") continue;
        plays.delete(uri);
        plays.set(uri, String(track.playcount));
      }
    }
    cap(plays, MAX_PLAYS);
    schedule();
  }

  function watchGraphql() {
    const nativeFetch = window.fetch;
    if (typeof nativeFetch !== "function") return;
    window.fetch = function (input, init) {
      const reply = nativeFetch.apply(this, arguments);
      let url = "";
      try {
        url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
      } catch {}
      if (!PATHFINDER.test(url)) return reply;
      graphql.inflight++;
      // Registered before the caller gets the promise, so this clone is
      // taken before the page can read the body.
      reply
        .then((res) => res.clone().json())
        .then(readGraphql)
        .catch(() => {})
        .then(() => {
          graphql.inflight--;
          for (const fn of [...graphqlWaiters]) fn();
        });
      return reply;
    };
  }

  if (cropping()) watchGraphql();

  // Spotify's desktop app shows each track's play count on an album page; its
  // web player leaves the column out (the album's columns there are
  // `isWebPlayer ? [] : [PLAYS]`), though the counts come with the album's
  // data either way. The column is put back with a "Plays" header (English)
  // and the 4-column template Spotify gives an artist's Popular list. Only on
  // the 3-column album layout this was measured on (2026-11-01): if Spotify
  // ever ships the column itself, or another layout, this stands down.
  const PLAYS_TRACK = "[var1] minmax(var(--var1-min-width), var(--var1-max-width, 2fr)) ";
  const PLAYS_MIN_WIDTH = "120px";
  /** Spotify's global type classes (`e-<build>-text`, `encore-…`,
   *  `standalone-…`), not its per-build hashed module classes. */
  const TYPE_CLASS = /^(e-\d+-|encore-|standalone-)/;
  let playsFormat = null;

  /** As the desktop app shows it: grouped digits, nothing below 1. */
  function formatPlays(raw) {
    const n = Number(raw);
    if (!(n >= 1)) return "";
    if (!playsFormat) {
      try {
        playsFormat = new Intl.NumberFormat(document.documentElement.lang || "en-US");
      } catch {
        playsFormat = new Intl.NumberFormat("en-US");
      }
    }
    return playsFormat.format(n);
  }

  function placeCell(row, role, text, typeFrom) {
    const last = row.querySelector(`:scope > [role="${role}"][aria-colindex="3"]`);
    let cell = row.querySelector(":scope > .st-plays");
    if (!last) {
      cell?.remove();
      return;
    }
    if (!cell) {
      cell = document.createElement("div");
      cell.className = "st-plays";
      cell.setAttribute("role", role);
      cell.appendChild(document.createElement("div"));
    }
    if (cell.nextElementSibling !== last) row.insertBefore(cell, last);
    const label = cell.firstElementChild;
    if (!label) return;
    const type = [...(typeFrom?.classList ?? [])].filter((c) => TYPE_CLASS.test(c)).join(" ");
    if (type && label.className !== type) label.className = type;
    if (label.textContent !== text) label.textContent = text;
  }

  /** Idempotent, like `apply`: it runs from the MutationObserver. */
  function playsColumn() {
    if (currentPage().kind !== "album") return;
    const grid = document.querySelector('[data-testid="album-page"] [data-testid="track-list"]');
    if (!grid) return;
    const template = grid.style.getPropertyValue("--grid-template-columns");
    if (!grid.hasAttribute("data-st-plays")) {
      if (grid.getAttribute("aria-colcount") !== "3" || !template.includes("[last]") || template.includes("[var1]")) {
        return;
      }
      grid.setAttribute("data-st-plays", "");
    }
    // Spotify rewrites the template now and then (a column resized): the
    // column goes back in each time.
    if (template.includes("[last]") && !template.includes("[var1]")) {
      grid.style.setProperty("--grid-template-columns", template.replace("[last]", `${PLAYS_TRACK}[last]`));
    }
    if (!grid.style.getPropertyValue("--var1-min-width")) grid.style.setProperty("--var1-min-width", PLAYS_MIN_WIDTH);
    const header = grid.querySelector('[role="row"][aria-rowindex="1"]');
    if (header) {
      placeCell(header, "columnheader", "Plays", header.querySelector('[aria-colindex="2"] [data-encore-id="text"]'));
    }
    for (const row of grid.querySelectorAll(ROW)) {
      const uri = rowUri(row);
      const type = row.querySelector(':scope > [aria-colindex="3"] [data-encore-id="text"]');
      placeCell(row, "gridcell", uri ? formatPlays(plays.get(uri)) : "", type);
    }
  }

  function playRow(row) {
    const track = rowUri(row);
    if (!track) return refuse();
    const page = currentPage();
    if (page.kind === "liked") return playLiked(track);
    const grid = closest(row, '[role="grid"]');
    if ((page.kind === "album" || page.kind === "playlist") && grid && grid === mainTracklist()) {
      return playContext(page.uri, track);
    }
    playTrack(track);
  }

  function playCard(card) {
    // The first link is the card's title, which names what the card is.
    const ref = hrefRef(card.querySelector("a[href]")?.getAttribute("href"));
    if (ref && CONTEXT_KINDS.includes(ref.kind)) return playContext(ref.uri, null);
    if (ref && (ref.kind === "track" || ref.kind === "episode")) return playTrack(ref.uri);
    refuse();
  }

  function playPage() {
    const page = currentPage();
    if (page.kind === "liked") return playLiked(null);
    if (CONTEXT_KINDS.includes(page.kind)) return playContext(page.uri, null);
    if (page.kind === "track" || page.kind === "episode") return playTrack(page.uri);
    refuse();
  }

  /** Spotify's own is a shuffle toggle for its web player, which never plays here. */
  function shufflePage() {
    const page = currentPage();
    if (page.kind === "liked") return signal("play?liked=1&shuffle=1");
    if (CONTEXT_KINDS.includes(page.kind)) return signal(`play?context=${enc(page.uri)}&shuffle=1`);
    refuse();
  }

  function route(target) {
    if (closest(target, SHUFFLE_SELECTOR)) return shufflePage();
    const btn = closest(target, PLAY_SELECTOR);
    if (!btn) return refuse();
    if (isPause(btn) || btn.matches('[data-testid="control-button-playpause"]')) return toggle();
    const row = closest(btn, ROW_SELECTOR);
    if (row) return playRow(row);
    const card = closest(btn, CARD_SELECTOR);
    if (card) return playCard(card);
    if (closest(btn, '[data-testid="action-bar"], [data-testid="topbar"]')) return playPage();
    refuse();
  }

  function block(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  // Listeners sit on `window` in the capture phase — the very first stop of
  // every event — and this script runs before any of the page's, so ours are
  // first even among the page's own window listeners.
  function guard(e) {
    if (!cropping() || !closest(e.target, BLOCK_SELECTOR)) return;
    block(e);
    if (e.type === "click") route(e.target);
  }

  for (const type of ["pointerdown", "mousedown", "click"]) {
    window.addEventListener(type, guard, true);
  }
  // A row is played by double-click (or Enter while focused), not by click.
  // A double-click on a button inside the row was already routed by its
  // clicks; on a link it navigated.
  window.addEventListener(
    "dblclick",
    (e) => {
      if (!cropping()) return;
      const row = closest(e.target, ROW_SELECTOR);
      if (!row && !closest(e.target, BLOCK_SELECTOR)) return;
      block(e);
      if (row && !closest(e.target, "button, a") && rowUri(row)) playRow(row);
    },
    true,
  );

  const popupOpen = () =>
    [...document.querySelectorAll(POPUP_SELECTOR)].some(
      (el) => !el.closest("#onetrust-consent-sdk") && el.checkVisibility(),
    );

  function goBack() {
    if (depth() > 0) window.__strataBack();
    else signal("back");
  }

  window.addEventListener(
    "keydown",
    (e) => {
      const typing = !!closest(e.target, TYPING_SELECTOR);
      // Once the user clicks into this webview it owns the keyboard, so
      // Strata's own shortcuts never fire.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        block(e);
        if (!e.repeat) signal("search");
        return;
      }
      // The browser's own back/forward keys would walk the page's unbounded
      // history.
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        block(e);
        if (e.repeat) return;
        if (e.key === "ArrowLeft") goBack();
        else signal("forward");
        return;
      }
      if (e.key === "Escape" && (!typing || e.target?.id === "st-find-input")) {
        if (popupOpen()) return;
        block(e);
        signal("close");
        return;
      }
      if (typing || !cropping()) return;
      // Spotify's web player binds Space to play/pause and Enter to play the
      // focused row, and must never see either.
      if (e.key !== " " && e.key !== "Enter") return;
      const control = closest(e.target, INTERACTIVE_SELECTOR);
      if (control) {
        block(e);
        if (!e.repeat) control.click();
        return;
      }
      if (e.key === " ") {
        block(e);
        if (!e.repeat) toggle();
        return;
      }
      const row = closest(e.target, ROW_SELECTOR);
      if (row) {
        block(e);
        if (!e.repeat && rowUri(row)) playRow(row);
      }
    },
    true,
  );

  // The mouse's back/forward buttons: Chromium walks the page's history on
  // the release unless the page cancels it.
  window.addEventListener(
    "mouseup",
    (e) => {
      if (e.button !== 3 && e.button !== 4) return;
      block(e);
      if (e.button === 3) goBack();
      else signal("forward");
    },
    true,
  );
  for (const type of ["mousedown", "auxclick"]) {
    window.addEventListener(type, (e) => (e.button === 3 || e.button === 4) && block(e), true);
  }

  // Every history entry this document writes carries its position in the
  // stack — `__strataIdx` in its state. `home` is the entry Strata last opened
  // a page on, so `depth()` is how far the user has browsed past it. That
  // bounds back: without it, one click could walk into whatever an earlier
  // panel showed (the webview's history spans them all).
  const idxOf = (state) =>
    state && typeof state === "object" && Number.isInteger(state.__strataIdx) ? state.__strataIdx : 0;
  // Spotify's router state is a plain object; it reads its own keys and
  // ignores ours.
  const stamp = (state, idx) =>
    state == null
      ? { __strataIdx: idx }
      : typeof state === "object" && !Array.isArray(state)
        ? { ...state, __strataIdx: idx }
        : state;
  const nativePush = history.pushState.bind(history);
  const nativeReplace = history.replaceState.bind(history);
  history.pushState = function (state, title, url) {
    return nativePush(stamp(state, idxOf(history.state) + 1), title, url);
  };
  history.replaceState = function (state, title, url) {
    return nativeReplace(stamp(state, idxOf(history.state)), title, url);
  };

  let home = idxOf(history.state);
  const depth = () => Math.max(0, idxOf(history.state) - home);

  window.__strataDepth = depth;
  window.__strataHome = () => {
    cancelPreload();
    home = idxOf(history.state);
  };

  // A back is in flight until its popstate lands (or a second passes, if it
  // never does): a fast double-click is one step, not two — the second would
  // otherwise read the depth before the first has moved it.
  const BACK_PENDING_MS = 1000;
  let backAt = -Infinity;
  window.__strataBack = () => {
    if (depth() <= 0 || performance.now() - backAt < BACK_PENDING_MS) return;
    backAt = performance.now();
    history.back();
  };
  window.addEventListener("popstate", () => (backAt = -Infinity), true);

  const NAV_VEIL_MS = 2000;

  /** Move Spotify's router to `path` without reloading the app: push (or
   *  replace) the history entry, then fire the popstate its history listener
   *  re-renders on. */
  function navigateTo(path, replace) {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) return;
    // No Spotify app here to listen (still booting, or a static page): load.
    // Absolute, so it lands on the web player whatever this document is.
    const load = () => location.assign(`https://${CROP_HOST}${path}`);
    if (!cropping() || !findMain()) {
      load();
      return;
    }
    const searching = currentPage().kind === "search" && pathRef(path).kind === "search";
    // The shape Spotify's own router writes: { key, state }.
    const state = { key: Math.random().toString(36).slice(2, 8), state: {} };
    try {
      if (replace) history.replaceState(state, "", path);
      else history.pushState(state, "", path);
    } catch {
      load();
      return;
    }
    home = idxOf(history.state);
    if (!searching) {
      const before = document.title;
      veil(() => document.title !== before, NAV_VEIL_MS);
    }
    dispatchEvent(new PopStateEvent("popstate", { state }));
  }

  window.__strataNavigate = (path, replace) => {
    cancelPreload();
    navigateTo(path, replace);
    if (typeof path === "string" && pathRef(path).kind === "search") showSearch(path);
  };

  // A hidden page gets no animation frames and its timers are throttled (a
  // long chain of them to once a minute), so every preload wait wakes on
  // events (DOM changes, the page's GraphQL replies, one-off timers), never
  // on rAF or polling.

  /** Long enough for a page's route code to load and its query to start: a
   *  page that fetched nothing by then had its data cached. */
  const PRELOAD_GRACE_MS = 1500;
  const PRELOAD_STEP_MS = 15000;
  const PRELOAD_BOOT_MS = 20000;
  const PRELOAD_PATH = /^\/(album|artist|playlist)\/[A-Za-z0-9]{1,64}$/;
  let preloadToken = 0;

  function cancelPreload() {
    preloadToken++;
  }

  /** The backend's page probe calls this before it reads where the page is,
   *  so a preload can't move it between that answer and the route Strata
   *  plans from it (spotify_view.rs `PAGE_PROBE`). */
  window.__strataStopPreload = cancelPreload;

  function until(test, maxMs, wakeAt = []) {
    return new Promise((resolve) => {
      if (test()) {
        resolve(true);
        return;
      }
      let done = false;
      const retest = () => test() && finish(true);
      const observer = new MutationObserver(retest);
      const timers = wakeAt.map((ms) => setTimeout(retest, ms));
      timers.push(setTimeout(() => finish(test()), maxMs));
      function finish(ok) {
        if (done) return;
        done = true;
        observer.disconnect();
        graphqlWaiters.delete(retest);
        timers.forEach(clearTimeout);
        resolve(ok);
      }
      observer.observe(document.documentElement, { childList: true, subtree: true });
      graphqlWaiters.add(retest);
    });
  }

  async function visit(path, live) {
    const uri = pathRef(path).uri;
    const since = performance.now();
    if (location.pathname.replace(/^\/intl-[a-z-]+(?=\/)/i, "") !== path) navigateTo(path, true);
    await until(
      () =>
        !live() ||
        (graphql.inflight === 0 &&
          ((seenAt.get(uri) ?? -Infinity) >= since || performance.now() - since >= PRELOAD_GRACE_MS)),
      PRELOAD_STEP_MS,
      [PRELOAD_GRACE_MS],
    );
  }

  async function preload(paths, n, live) {
    // A fresh document: the router can't be moved before the web player's
    // shell is up (navigateTo would reload instead).
    await until(() => !live() || !!findMain(), PRELOAD_BOOT_MS);
    if (!live() || !findMain()) return;
    for (const path of paths) {
      await visit(path, live);
      if (!live()) return;
    }
    signal(`preloaded?n=${n}`);
  }

  window.__strataPreload = (paths, n) => {
    if (!cropping() || !Array.isArray(paths) || paths.length === 0 || !Number.isSafeInteger(n) || n < 0) return;
    if (!paths.every((p) => typeof p === "string" && PRELOAD_PATH.test(p))) return;
    const token = ++preloadToken;
    preload(paths, n, () => token === preloadToken);
  };

  function boot() {
    if (!addStyle()) {
      requestAnimationFrame(boot);
      return;
    }
    const root = document.documentElement;
    if (!cropping()) {
      root.classList.remove("st-boot", "st-crop");
      if (document.body) closeButton();
      else document.addEventListener("DOMContentLoaded", closeButton, { once: true });
      return;
    }
    root.classList.add("st-crop");
    veil(() => {
      if (!apply()) return false;
      chrome();
      return true;
    }, 4000);

    // `href`: a tracklist row reused for another track changes little else
    // (the Plays column must follow it).
    new MutationObserver(schedule).observe(root, {
      childList: true,
      subtree: true,
      attributeFilter: ["class", "style", "href"],
    });
  }

  boot();
})();
