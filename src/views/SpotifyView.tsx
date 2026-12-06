// Spotify page view — a real open.spotify.com page (artist, album, playlist,
// Liked Songs, search), cropped to its centre panel and embedded as a child
// webview inside this window (src-tauri/src/spotify_view.rs).
//
// The webview is a native layer above the DOM: it can't be overlapped by
// anything React draws, so this panel only ever renders the frame *around*
// the reserved slot, and pushes that slot's rect to the backend whenever it
// moves. The panel is full-bleed — the page fills the window inside a
// hairline glass bezel — with no header or title strip: the page carries
// its own controls (injected by spotify_view.js), a close button and on the
// search page a search box, and App hides the rest of the app while it is
// open, window controls included. The page's own play and shuffle controls
// report what they were asked to play (`spotify-view://play`) and Strata
// plays it on the desktop client.

import { useEffect, useRef, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import {
  api,
  onSpotifyViewBack,
  onSpotifyViewClose,
  onSpotifyViewForward,
  onSpotifyViewPlay,
  onSpotifyViewPlayed,
  onSpotifyViewQuery,
  onSpotifyViewSearch,
  type SpotifyPage,
  type SpotifyViewPlay,
  type SpotifyViewPlayed,
  type ViewRect,
} from "../lib/api";
import { playerView, usePlayerStore } from "../lib/player";
import { controlBlocked } from "../lib/playerMath";
import type { Track } from "../lib/types";
import { startContent } from "../ui/actions";
import { useDialogFocus } from "../ui/a11y";
import { LIKED_TTL } from "../ui/libraryData";
import {
  cancelLikedStart,
  isLikedContext,
  likedStartToken,
  playLiked,
  playLikedTrack,
  shuffleLiked,
} from "../ui/likedPlayback";
import { loadCache, useCachedList } from "../ui/queryCache";
import { useUi, type SpotifyPageRef } from "../ui/store";
import { useSceneShown, useWindowShown } from "../ui/windowShown";
import "./library.css";
import "./spotify-view.css";

/** The panel is keyed by this (App.tsx): a different page is a fresh panel. */
export function pageKey(ref: SpotifyPageRef): string {
  return ref.kind === "liked" || ref.kind === "search" || ref.kind === "library" ? ref.kind : `${ref.kind}:${ref.id}`;
}

/** Where the page sits while the panel is open, computed without it: the
 *  window inset by the panel's margin and bezel (spotify-view.css: margin
 *  `clamp(16px, 3vmin, 40px)`, bezel 4px), rounded as `push` rounds the
 *  stage's own rect. A preload lays the hidden page out at this size, so
 *  showing it needs no re-layout. */
export function stageRect(): ViewRect {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const inset = Math.min(40, Math.max(16, 0.03 * Math.min(w, h))) + 4;
  return {
    x: Math.round(inset),
    y: Math.round(inset),
    width: Math.round(w - 2 * inset),
    height: Math.round(h - 2 * inset),
  };
}

/** How long a track's lyrics must have settled before its pages are
 *  preloaded: a skip within it costs nothing. */
const PRELOAD_DELAY_MS = 2500;

/** Keep the hidden page view on the pages the now-playing menus open (the
 *  track's album, then its first artist, where the view rests: an artist
 *  page takes Spotify's desktop client 250 to 350 ms to draw, its other
 *  pages about 100 to 150, measured 2026-11-12), so a click finds them
 *  already there (spotify_view.rs `preload_spotify_view`). Only
 *  once `track`'s lyrics have settled (they show first, and get the network
 *  first), only while the canvas is on screen, and only for a track: not an
 *  episode, nor the DJ talking (no track). A minimized or hidden window lets
 *  the view go. */
export function useSpotifyPreload(track: Track | null, lyricsSettled: boolean) {
  const album = track?.uri.startsWith("spotify:track:") ? (track.album?.id ?? null) : null;
  const artist = album ? (track?.artists[0]?.id ?? null) : null;
  const scene = useSceneShown();
  const shown = useWindowShown();
  useEffect(() => {
    if (!album || !lyricsSettled || !scene) return;
    const t = setTimeout(() => {
      const pages: SpotifyPage[] = [{ kind: "album", id: album }];
      if (artist) pages.push({ kind: "artist", id: artist });
      api.preloadSpotifyView(pages, stageRect()).catch((e) => console.error("[strata] spotify preload", e));
    }, PRELOAD_DELAY_MS);
    return () => clearTimeout(t);
  }, [album, artist, lyricsSettled, scene]);
  useEffect(() => {
    if (!shown) api.releaseSpotifyView().catch((e) => console.error("[strata] spotify release", e));
  }, [shown]);
}

/** How long the pointer (or the keyboard focus) rests on something that
 *  opens a Spotify page before the page is warmed: passing over costs
 *  nothing. */
const WARM_DELAY_MS = 50;
let warmTimer: ReturnType<typeof setTimeout> | undefined;

function warm(page: SpotifyPage) {
  clearTimeout(warmTimer);
  api.warmSpotifyView(page, stageRect()).catch((e) => console.error("[strata] spotify warm", e));
}

/** Props for a control that opens `page`: resting on it, focusing it or
 *  pressing it routes Strata's own desktop client there out of sight
 *  (`warmSpotifyView`), so the page has drawn, or nearly, by the click.
 *  `pressOnly`: only pressing it, for a control the pointer passes often
 *  whose page would route the client off the preloaded ones (search). */
export function warmOn(page: SpotifyPage, { pressOnly = false } = {}) {
  if (pressOnly) return { onPointerDown: () => warm(page) };
  const later = () => {
    clearTimeout(warmTimer);
    warmTimer = setTimeout(() => warm(page), WARM_DELAY_MS);
  };
  const cancel = () => clearTimeout(warmTimer);
  return {
    onPointerEnter: later,
    onPointerLeave: cancel,
    onFocus: later,
    onBlur: cancel,
    onPointerDown: () => warm(page),
  };
}

/** The dialog's accessible name (the page shows its own title). */
function pageName(ref: SpotifyPageRef): string {
  if (ref.kind === "liked") return "Liked Songs";
  if (ref.kind === "search") return "Search";
  if (ref.kind === "library") return "Your Library";
  return ref.name;
}

/** What the backend is asked to show for `ref`. */
function toPage(ref: SpotifyPageRef, query: string): SpotifyPage {
  if (ref.kind === "search") return { kind: "search", query };
  if (ref.kind === "liked") return { kind: "liked" };
  if (ref.kind === "library") return { kind: "library" };
  return { kind: ref.kind, id: ref.id };
}

/** Liked Songs plays as Spotify's collection context (likedPlayback.ts). A
 *  row names its track, loaded or not. The action bar's Play starts at the
 *  top and its Shuffle at a random track, both of the loaded list (the peek
 *  drawer's cache entry, fetched if nothing is loaded). */
async function playLikedFrom(track: string | null, shuffle: boolean) {
  if (track) return playLikedTrack(track);
  // This start takes over now, not when the list arrives: a start made while
  // the list loads wins.
  cancelLikedStart();
  const token = likedStartToken();
  const depth = useUi.getState().likedDepth;
  let tracks: Track[];
  try {
    tracks = await loadCache(`liked:${depth}`, () => api.getSavedTracks(depth), true);
  } catch (e) {
    console.error("[strata] liked songs", e);
    return;
  }
  if (likedStartToken() !== token || tracks.length === 0) return;
  return shuffle ? shuffleLiked(tracks) : playLiked(tracks, 0);
}

/** Does `p` ask for what is already loaded and paused? A signed-in page shows
 *  a paused context's controls as "Play", so its action-bar Play and the
 *  current row's play arrive as fresh starts — meaning resume. Liked Songs
 *  reports itself as the user's collection or as its "Liked Songs" playlist
 *  (`isLikedContext`); an artist context comes back as none, so there the
 *  paused track being that artist's own is the sign (player.rs `verdict`). The
 *  paused track's own row resumes too. A shuffle is always a fresh start. */
function resumesPaused(p: SpotifyViewPlay): boolean {
  const v = playerView();
  const track = v.track;
  if (v.isPlaying || !track) return false;
  const context = v.contextUri;
  const here = (t: string | null) => t === null || t === track.uri;
  if (p.action === "track") return p.track === track.uri;
  if (p.action === "liked") return !p.shuffle && context != null && isLikedContext(context) && here(p.track);
  if (p.action !== "context" || p.shuffle || !here(p.track)) return false;
  if (p.context === context) return true;
  // The artist's own track, not one they feature on: a paused track with no
  // context is otherwise just as likely a lone one.
  const artist = /^spotify:artist:(.+)$/.exec(p.context)?.[1];
  return context == null && artist != null && track.artists[0]?.id === artist;
}

/** What a play control in a desktop-client page played, in the web page's
 *  terms (`SpotifyViewPlay`), so a resume is told apart the same way. */
export function desktopPlay(p: SpotifyViewPlayed): SpotifyViewPlay | null {
  // A row whose track isn't known: taken for a start.
  if (p.row && !p.uri) return null;
  const track = p.uri;
  const entity = /^\/(album|playlist|artist)\/([A-Za-z0-9]+)$/.exec(p.path);
  if (entity) return { action: "context", context: `spotify:${entity[1]}:${entity[2]}`, track, shuffle: false };
  if (p.path === "/collection/tracks") return { action: "liked", track, shuffle: false };
  return track ? { action: "track", track } : null;
}

/** A play control used inside the page. Starting playback returns to the
 *  canvas; pause/resume (a resume included) leaves the page open. */
function playFromPage(p: SpotifyViewPlay) {
  if (p.action === "toggle" || resumesPaused(p)) {
    const v = playerView();
    if (!controlBlocked(v, v.isPlaying ? "pause" : "play")) usePlayerStore.getState().togglePlay();
    return;
  }
  if (p.action === "context") {
    if (p.track) startContent.contextTrack(p.context, p.track);
    else if (p.shuffle) startContent.shuffledContext(p.context);
    else startContent.context(p.context);
  } else if (p.action === "track") {
    startContent.track(p.track);
  } else {
    playLikedFrom(p.track, p.shuffle);
  }
  useUi.getState().closeOverlay();
}

/** Ctrl+K pressed inside the page — the webview owns the keyboard while
 *  shown, so the app's own Ctrl+K (App.tsx) never sees it. Same toggle. */
function toggleSearch() {
  const ui = useUi.getState();
  if (ui.overlay?.kind === "spotify" && ui.overlay.page.kind === "search") {
    ui.closeOverlay();
  } else {
    ui.setSearchQuery(""); // fresh open starts blank; history-back keeps it
    ui.openOverlay({ kind: "spotify", page: { kind: "search" } });
  }
}

/** Backend calls are serialised: show/hide are order-sensitive, and a fast
 *  open→close must not leave a visible webview behind a closed panel. */
let chain: Promise<unknown> = Promise.resolve();
function enqueue(call: () => Promise<unknown>, onError?: (e: unknown) => void) {
  const run = () =>
    call().catch((e) => {
      console.error("[strata] spotify view", e);
      onError?.(e);
    });
  chain = chain.then(run, run);
}

export function SpotifyView({ page: ref }: { page: SpotifyPageRef }) {
  const likedDepth = useUi((s) => s.likedDepth);
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogFocus(panelRef);
  const slot = useRef<HTMLDivElement>(null);
  // The webview is opaque to us: if it never comes up, the panel would just
  // sit there as an empty frame unless we say so.
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // Listeners first, so they are registered before the show they follow.
  useEffect(() => {
    const uns: UnlistenFn[] = [];
    let cancelled = false;
    const keep = (fn: UnlistenFn) => (cancelled ? fn() : uns.push(fn));
    // The page's own controls and keys (it owns the input while shown): its
    // ✕ and ESC, back/forward past its own history, Ctrl+K, its search box.
    onSpotifyViewClose(() => useUi.getState().closeOverlay()).then(keep);
    onSpotifyViewBack(() => useUi.getState().navBack()).then(keep);
    onSpotifyViewForward(() => useUi.getState().navForward()).then(keep);
    onSpotifyViewSearch(toggleSearch).then(keep);
    // Remembered so history-back to the search page brings the search back.
    onSpotifyViewQuery((q) => useUi.getState().setSearchQuery(q)).then(keep);
    onSpotifyViewPlay(playFromPage).then(keep);
    // A page the desktop client shows plays there itself; starting playback
    // returns to the canvas all the same, and a resume leaves the page open.
    onSpotifyViewPlayed((p) => {
      const play = p.library ? null : desktopPlay(p);
      if (!play || !resumesPaused(play)) useUi.getState().closeOverlay();
    }).then(keep);
    return () => {
      cancelled = true;
      uns.forEach((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const el = slot.current;
    if (!el) return;
    let live = true;
    let last = "";

    const push = (first: boolean) => {
      if (!live) return;
      const r = el.getBoundingClientRect();
      const rect: ViewRect = {
        x: Math.round(r.left),
        y: Math.round(r.top),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
      const key = `${rect.x},${rect.y},${rect.width},${rect.height}`;
      if (!first && key === last) return;
      last = key;
      if (first) {
        setFailed(false);
        // The search page opens on the remembered search (history-back
        // restores it; a fresh open cleared it).
        const page = toPage(ref, useUi.getState().searchQuery.trim());
        enqueue(
          () => api.showSpotifyView(page, rect),
          // Only Strata's own desktop client has Spotify's library: without
          // it, Strata's own library takes the panel's place.
          () => {
            if (ref.kind !== "library") return setFailed(true);
            // Only while this library panel is still what's open.
            const ui = useUi.getState();
            if (ui.overlay?.kind === "spotify" && ui.overlay.page.kind === "library") ui.replaceOverlay({ kind: "library" });
          },
        );
      } else {
        enqueue(() => api.setSpotifyViewBounds(rect));
      }
    };

    push(true);
    const ro = new ResizeObserver(() => push(false));
    ro.observe(el);
    // ResizeObserver covers the slot's size; a window resize also moves it.
    // (The panel doesn't animate in, so nothing else does.)
    const onResize = () => push(false);
    window.addEventListener("resize", onResize);

    return () => {
      live = false;
      ro.disconnect();
      window.removeEventListener("resize", onResize);
      enqueue(() => api.hideSpotifyView());
    };
    // `ref` is fixed for the panel's lifetime (App keys it by page).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  // Liked Songs on screen: keep its list loaded and fresh, so its play
  // controls start at once.
  useCachedList<Track[]>(`liked:${likedDepth}`, () => api.getSavedTracks(likedDepth), {
    ttlMs: LIKED_TTL,
    persist: true,
    enabled: ref.kind === "liked",
  });

  return (
    <div
      className="lib-panel spotify-panel"
      role="dialog"
      aria-label={pageName(ref)}
      tabIndex={-1}
      ref={panelRef}
      onClick={(e) => e.stopPropagation()}
    >
      {/* Reserved rect: the embedded page is painted over this by the OS. */}
      <div className="spotify-stage" ref={slot}>
        {failed && (
          <div className="spotify-failed">
            This Spotify page couldn't open.{" "}
            <button className="lib-retry" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
