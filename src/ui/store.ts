// Local UI state for the single-canvas architecture: toggleable elements,
// the summoned-surface stack, and transient status (the DJ interstitial).
// The Spotify connection state lives in src/ui/connect.ts.
// Playback state lives in src/lib/player.ts — never duplicated here.

import { useEffect } from "react";
import { create } from "zustand";

export type Overlay =
  | { kind: "library" }
  /** `section`: open on that section (default: the one it was left on). */
  | { kind: "settings"; section?: SettingsSection }
  | { kind: "queue" }
  /** A real open.spotify.com page, embedded as a child webview. Back to
   *  wherever it was opened from is the overlay history (mouse back). */
  | { kind: "spotify"; page: SpotifyPageRef };

/** Which Spotify page, plus its name (the panel's accessible name; the page
 *  shows its own title). The search page's query lives in `searchQuery`
 *  (history-back restores it). */
export type SpotifyPageRef =
  | { kind: "artist" | "album" | "playlist"; id: string; name: string }
  | { kind: "liked" }
  | { kind: "search" }
  /** Spotify's own Your Library, shown by Strata's own desktop client. */
  | { kind: "library" };

export type SettingsSection = "playback" | "lyrics" | "appearance" | "library" | "account" | "about";

export type BackdropMode = "ink" | "mesh" | "aurora";

const BACKDROP_MODES: readonly string[] = ["ink", "mesh", "aurora"] satisfies BackdropMode[];
const BACKDROP_KEY = "strata.backdrop";

/** Ink by default. Anything else stored, such as "cover" (the retired
 *  blurred-cover mode), is dropped so the window follows the default. */
function loadBackdropMode(): BackdropMode {
  const stored = localStorage.getItem(BACKDROP_KEY);
  if (stored !== null && BACKDROP_MODES.includes(stored)) return stored as BackdropMode;
  if (stored !== null) localStorage.removeItem(BACKDROP_KEY);
  return "ink";
}

/** The drawer's selected playlist; null = Liked Songs. The name rides along
 *  so the header is right at boot, before the playlist list has loaded. */
export type PeekPlaylist = { id: string; name: string } | null;

const PEEK_PLAYLIST_KEY = "strata.peekPlaylist";

function loadPeekPlaylist(): PeekPlaylist {
  try {
    const raw = localStorage.getItem(PEEK_PLAYLIST_KEY);
    const v = raw ? (JSON.parse(raw) as PeekPlaylist) : null;
    return v && typeof v.id === "string" && typeof v.name === "string" ? v : null;
  } catch {
    return null;
  }
}

const WORD_SYNC_KEY = "strata.wordSync";

/** Word-by-word lyric fill (when the track has per-word timings). Off = the
 *  same data renders as line-by-line karaoke. Default on. */
function loadWordSync(): boolean {
  return localStorage.getItem(WORD_SYNC_KEY) !== "0";
}

/** How many Liked Songs the drawer fetches (backend paginates up to 2000). */
export type LikedDepth = 500 | 1000 | 2000;

const LIKED_DEPTH_KEY = "strata.likedDepth";

function loadLikedDepth(): LikedDepth {
  const v = Number(localStorage.getItem(LIKED_DEPTH_KEY));
  return v === 1000 || v === 2000 ? v : 500;
}

const LYRICS_ON_KEY = "strata.lyricsOn";

/** Whether the lyrics column is shown — a layout choice (Settings › Lyrics);
 *  fetching is `lyricsNetwork`. Default on. */
function loadLyricsOn(): boolean {
  return localStorage.getItem(LYRICS_ON_KEY) !== "0";
}

const LYRICS_NETWORK_KEY = "strata.lyricsNetwork";

/** Whether lyrics may be fetched from the online providers at all. Off is
 *  the privacy opt-out (hiding the pane alone keeps fetching for the energy
 *  proxy). Default on. */
function loadLyricsNetwork(): boolean {
  return localStorage.getItem(LYRICS_NETWORK_KEY) !== "0";
}

type UiState = {
  lyricsOn: boolean;
  peekOpen: boolean;
  /** null = Liked Songs */
  peekPlaylist: PeekPlaylist;
  overlay: Overlay | null;
  /** DJ was just requested: show the DJ interstitial until a track arrives.
   *  `fromUri` = the track playing at click time (its change = DJ started). */
  djPending: { fromUri: string | null; at: number } | null;
  /** Window backdrop in album colors: ink blobs, a living gradient, or aurora. */
  backdropMode: BackdropMode;
  likedDepth: LikedDepth;
  /** Word-by-word lyric fill; off = line-by-line even when word data exists. */
  wordSync: boolean;
  /** Fetch lyrics from the online providers; off = nothing is ever sent. */
  lyricsNetwork: boolean;
  /** The search page's last search, as its in-page search box reports it.
   *  Lives here (not component state) so mouse-back from an album returns
   *  to the search WITH its results; fresh opens (Ctrl+K / top bar) clear it
   *  at the call site. */
  searchQuery: string;

  toggleLyrics: () => void;
  togglePeek: () => void;
  setPeekOpen: (open: boolean) => void;
  setPeekPlaylist: (p: PeekPlaylist) => void;
  openOverlay: (o: Overlay) => void;
  /** Swap the overlay on screen for `o`, as if `o` had been opened instead. */
  replaceOverlay: (o: Overlay) => void;
  closeOverlay: () => void;
  setDjPending: (p: { fromUri: string | null; at: number } | null) => void;
  setBackdropMode: (m: BackdropMode) => void;
  setLikedDepth: (d: LikedDepth) => void;
  setWordSync: (on: boolean) => void;
  setLyricsNetwork: (on: boolean) => void;
  setSearchQuery: (q: string) => void;
  /** ESC semantics: dismiss the topmost surface. */
  dismissTop: () => void;
  /** Account boundary: close whatever is open and forget the overlay
   *  history and search text (they name the previous account's playlists). */
  resetForAccountChange: () => void;
  /** Browser-style overlay history for the mouse back/forward buttons.
   *  Every openOverlay/closeOverlay records the prior surface (and clears the
   *  forward stack, like a browser); navBack/navForward move without recording. */
  navBack: () => void;
  navForward: () => void;
};

/** Transient surfaces (context menus, switchers, popovers held as local
 *  component state) are invisible to the overlay field, so ESC used to close
 *  the overlay *underneath* an open menu. They register here while open; ESC
 *  dismisses the most recent registration first, then the overlay, then the
 *  drawer. Never rendered — module-level, not UI state. */
type Dismissable = { close: () => void; restoreFocus: HTMLElement | null };
const dismissStack: Dismissable[] = [];

/** Register a transient surface's closer for ESC. Returns the unregister
 *  function (call it when the surface closes for any other reason). Focus
 *  goes back to `restoreFocus` (typically the trigger) after an ESC dismiss. */
export function registerDismissable(
  close: () => void,
  restoreFocus: HTMLElement | null = null,
): () => void {
  const entry: Dismissable = { close, restoreFocus };
  dismissStack.push(entry);
  return () => {
    const i = dismissStack.indexOf(entry);
    if (i >= 0) dismissStack.splice(i, 1);
  };
}

/** True while a transient surface (menu/switcher) is registered on top. */
export function hasDismissable(): boolean {
  return dismissStack.length > 0;
}

/** Hook form: registers `close` while `open` is true. `trigger` receives
 *  focus back after an ESC dismiss so keyboard users don't lose their place. */
export function useDismissable(
  open: boolean,
  close: () => void,
  trigger?: HTMLElement | null,
): void {
  useEffect(() => {
    if (!open) return;
    return registerDismissable(close, trigger ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

/** Overlay history stacks (module-level: not UI state, never rendered). */
let histBack: (Overlay | null)[] = [];
let histFwd: (Overlay | null)[] = [];
const HIST_MAX = 50;

export const useUi = create<UiState>((set, get) => ({
  lyricsOn: loadLyricsOn(),
  peekOpen: false,
  peekPlaylist: loadPeekPlaylist(),
  overlay: null,
  djPending: null,
  backdropMode: loadBackdropMode(),
  likedDepth: loadLikedDepth(),
  wordSync: loadWordSync(),
  lyricsNetwork: loadLyricsNetwork(),
  searchQuery: "",

  toggleLyrics: () => {
    const on = !get().lyricsOn;
    localStorage.setItem(LYRICS_ON_KEY, on ? "1" : "0");
    set({ lyricsOn: on });
  },
  togglePeek: () => set((s) => ({ peekOpen: !s.peekOpen })),
  setPeekOpen: (open) => set({ peekOpen: open }),
  setPeekPlaylist: (p) => {
    try {
      if (p) localStorage.setItem(PEEK_PLAYLIST_KEY, JSON.stringify(p));
      else localStorage.removeItem(PEEK_PLAYLIST_KEY);
    } catch {
      /* best-effort */
    }
    set({ peekPlaylist: p });
  },
  openOverlay: (o) => {
    histBack.push(get().overlay);
    if (histBack.length > HIST_MAX) histBack.shift();
    histFwd = [];
    set({ overlay: o });
  },
  replaceOverlay: (o) => set({ overlay: o }),
  closeOverlay: () => {
    if (get().overlay !== null) {
      histBack.push(get().overlay);
      if (histBack.length > HIST_MAX) histBack.shift();
      histFwd = [];
    }
    set({ overlay: null });
  },
  setDjPending: (p) => set({ djPending: p }),
  setBackdropMode: (m) => {
    localStorage.setItem(BACKDROP_KEY, m);
    set({ backdropMode: m });
  },
  setLikedDepth: (d) => {
    localStorage.setItem(LIKED_DEPTH_KEY, String(d));
    set({ likedDepth: d });
  },
  setWordSync: (on) => {
    localStorage.setItem(WORD_SYNC_KEY, on ? "1" : "0");
    set({ wordSync: on });
  },
  setLyricsNetwork: (on) => {
    localStorage.setItem(LYRICS_NETWORK_KEY, on ? "1" : "0");
    set({ lyricsNetwork: on });
  },
  setSearchQuery: (q) => set({ searchQuery: q }),

  dismissTop: () => {
    const top = dismissStack.pop();
    if (top) {
      top.close();
      top.restoreFocus?.focus?.();
      return;
    }
    const s = get();
    if (s.overlay) s.closeOverlay();
    else if (s.peekOpen) set({ peekOpen: false });
  },

  resetForAccountChange: () => {
    histBack = [];
    histFwd = [];
    dismissStack.length = 0;
    set({ overlay: null, searchQuery: "", peekOpen: false, djPending: null });
  },

  navBack: () => {
    if (histBack.length === 0) return;
    histFwd.push(get().overlay);
    set({ overlay: histBack.pop()! });
  },
  navForward: () => {
    if (histFwd.length === 0) return;
    histBack.push(get().overlay);
    set({ overlay: histFwd.pop()! });
  },
}));
