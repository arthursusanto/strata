import { useEffect } from "react";
import { create } from "zustand";

export type Overlay =
  | { kind: "library" }
  | { kind: "settings"; section?: SettingsSection }
  | { kind: "queue" }
  | { kind: "spotify"; page: SpotifyPageRef };

export type SpotifyPageRef =
  | { kind: "artist" | "album" | "playlist"; id: string; name: string }
  | { kind: "liked" }
  | { kind: "search" }
  | { kind: "library" };

export type SettingsSection = "playback" | "lyrics" | "appearance" | "library" | "account" | "about";

export type BackdropMode = "ink" | "mesh" | "aurora";

const BACKDROP_MODES: readonly string[] = ["ink", "mesh", "aurora"] satisfies BackdropMode[];
const BACKDROP_KEY = "strata.backdrop";

function loadBackdropMode(): BackdropMode {
  const stored = localStorage.getItem(BACKDROP_KEY);
  if (stored !== null && BACKDROP_MODES.includes(stored)) return stored as BackdropMode;
  if (stored !== null) localStorage.removeItem(BACKDROP_KEY);
  return "ink";
}

/** null = Liked Songs. */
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

function loadWordSync(): boolean {
  return localStorage.getItem(WORD_SYNC_KEY) !== "0";
}

export type LikedDepth = 500 | 1000 | 2000;

const LIKED_DEPTH_KEY = "strata.likedDepth";

function loadLikedDepth(): LikedDepth {
  const v = Number(localStorage.getItem(LIKED_DEPTH_KEY));
  return v === 1000 || v === 2000 ? v : 500;
}

const LYRICS_ON_KEY = "strata.lyricsOn";

function loadLyricsOn(): boolean {
  return localStorage.getItem(LYRICS_ON_KEY) !== "0";
}

const LYRICS_NETWORK_KEY = "strata.lyricsNetwork";

/** Hiding the lyrics pane alone keeps fetching, for the energy proxy. */
function loadLyricsNetwork(): boolean {
  return localStorage.getItem(LYRICS_NETWORK_KEY) !== "0";
}

type UiState = {
  lyricsOn: boolean;
  peekOpen: boolean;
  peekPlaylist: PeekPlaylist;
  overlay: Overlay | null;
  djPending: { fromUri: string | null; at: number } | null;
  backdropMode: BackdropMode;
  likedDepth: LikedDepth;
  wordSync: boolean;
  lyricsNetwork: boolean;
  /** Here, not component state, so mouse-back from an album returns to the
   *  search with its results. */
  searchQuery: string;

  toggleLyrics: () => void;
  togglePeek: () => void;
  setPeekOpen: (open: boolean) => void;
  setPeekPlaylist: (p: PeekPlaylist) => void;
  openOverlay: (o: Overlay) => void;
  replaceOverlay: (o: Overlay) => void;
  closeOverlay: () => void;
  setDjPending: (p: { fromUri: string | null; at: number } | null) => void;
  setBackdropMode: (m: BackdropMode) => void;
  setLikedDepth: (d: LikedDepth) => void;
  setWordSync: (on: boolean) => void;
  setLyricsNetwork: (on: boolean) => void;
  setSearchQuery: (q: string) => void;
  dismissTop: () => void;
  resetForAccountChange: () => void;
  navBack: () => void;
  navForward: () => void;
};

/** Menus held as local component state register here while open, so ESC
 *  closes them before the overlay underneath. */
type Dismissable = { close: () => void; restoreFocus: HTMLElement | null };
const dismissStack: Dismissable[] = [];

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

export function useDismissable(
  open: boolean,
  close: () => void,
  trigger?: HTMLElement | null,
): void {
  useEffect(() => {
    if (!open) return;
    return registerDismissable(close, trigger ?? null);
  }, [open]);
}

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
