// Thin, fully-typed wrappers over the Tauri command bridge. This is the single
// place the UI touches the backend — a future GUI rewrite reuses it as-is.
//
// Note: Tauri maps camelCase JS arg keys to the Rust commands' snake_case params.

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AlbumFull,
  ConnectProgress,
  Device,
  Lyrics,
  LyricsVersionInfo,
  Page,
  PlaybackEvent,
  PlaybackState,
  PlaylistSummary,
  PlaylistTracks,
  Queue,
  RememberedLyrics,
  SessionState,
  SetupState,
  SpotifyLink,
  SpotifyReady,
  SpotifyWindow,
  Track,
  UserProfile,
} from "./types";

/** Placement of the embedded Spotify page, in CSS pixels of the main webview
 *  (= logical pixels of the window). */
export type ViewRect = { x: number; y: number; width: number; height: number };

/** A page of open.spotify.com the embedded view can show. */
export type SpotifyPage =
  | { kind: "artist"; id: string } // /artist/{id}
  | { kind: "album"; id: string } // /album/{id}
  | { kind: "playlist"; id: string } // /playlist/{id}
  | { kind: "liked" } // /collection/tracks
  | { kind: "search"; query: string } // "" → /search (browse), else /search/{query}
  | { kind: "library" }; // Spotify's own Your Library (the desktop client only)

/** A play control used inside the page. Those controls never play there
 *  (that would hand the session to Spotify's web player): they report what
 *  was asked for, and Strata plays it on the desktop client. */
export type SpotifyViewPlay =
  /** `context` = spotify:(album|playlist|artist):<id>; `track` only for album/playlist. */
  | { action: "context"; context: string; track: string | null; shuffle: boolean }
  /** One spotify:(track|episode):<id> outside a page context. */
  | { action: "track"; track: string }
  /** Liked Songs, starting at `track`, or shuffled (never both). */
  | { action: "liked"; track: string | null; shuffle: boolean }
  /** Pause/resume what's playing. */
  | { action: "toggle" };

/** A start position as the backend takes it: whole milliseconds (a
 *  fraction fails the whole command), never negative. */
const wholeMs = (ms?: number) => (ms == null ? undefined : Math.max(0, Math.round(ms)));

export const api = {
  // setup / auth
  getSetupState: () => invoke<SetupState>("get_setup_state"),
  /** Saves the Client ID; a different one than before also ends the session
   *  (its tokens belong to the old developer app). */
  setClientId: (clientId: string) => invoke<void>("set_client_id", { clientId }),
  /** Rejects with a `LoginError` ({ kind, message }). */
  startLogin: () => invoke<UserProfile>("start_login"),
  cancelLogin: () => invoke<void>("cancel_login"),
  getSession: () => invoke<SessionState>("get_session"),
  logout: () => invoke<void>("logout"),

  // playback (read)
  getPlayback: () => invoke<PlaybackState | null>("get_playback"),
  getDevices: () => invoke<Device[]>("get_devices"),
  getQueue: () => invoke<Queue>("get_queue"),

  // playback (transport). Starts resolve only once Spotify reports the
  // content playing (a 204 alone proves nothing); see player.rs.
  resume: () => invoke<void>("resume"),
  /** Resolves only once something is playing: Spotify accepts a resume with
   *  nothing loaded and plays nothing. */
  resumeConfirmed: () => invoke<void>("resume_confirmed"),
  pause: () => invoke<void>("pause"),
  next: () => invoke<void>("next_track"),
  previous: () => invoke<void>("previous_track"),
  seek: (positionMs: number) => invoke<void>("seek", { positionMs }),
  setVolume: (percent: number) => invoke<void>("set_volume", { percent }),
  setShuffle: (enabled: boolean) => invoke<void>("set_shuffle", { enabled }),
  setRepeat: (mode: string) => invoke<void>("set_repeat", { mode }),
  transferPlayback: (deviceId: string, play: boolean) =>
    invoke<void>("transfer_playback", { deviceId, play }),
  addToQueue: (uri: string) => invoke<void>("add_to_queue", { uri }),
  /** `deviceId` as for `playContextTrack`. */
  playContext: (contextUri: string, offsetPosition?: number, deviceId?: string) =>
    invoke<void>("play_context", { contextUri, offsetPosition, deviceId }),
  /** On `deviceId` if given (it need not be active), else the active device;
   *  `positionMs` into the track if given. Resolves to the context Spotify
   *  reports for it (Liked Songs, started as the user's collection, comes
   *  back as a playlist). */
  playContextTrack: (contextUri: string, trackUri: string, deviceId?: string, positionMs?: number) =>
    invoke<string | null>("play_context_track", { contextUri, trackUri, deviceId, positionMs: wholeMs(positionMs) }),
  /** One track or episode, started in its own album or show (the desktop
   *  client no longer plays a bare list of tracks); `deviceId` and
   *  `positionMs` as above. */
  playTrack: (uri: string, deviceId?: string, positionMs?: number) =>
    invoke<void>("play_track", { uri, deviceId, positionMs: wholeMs(positionMs) }),

  // spotify process management
  ensureSpotifyReady: () => invoke<SpotifyReady>("ensure_spotify_ready"),
  /** One of a fixed set of Spotify pages in the default browser. */
  openLink: (link: SpotifyLink) => invoke<void>("open_link", { link }),
  /** Un-hide the managed desktop client so the user can sign in to it, and
   *  suspend the hide watchdog until `ensureSpotifyReady` succeeds again. */
  showSpotifyForLogin: () => invoke<void>("show_spotify_for_login"),
  /** The desktop client's window state, for the "Spotify app" toggle. */
  getSpotifyWindow: () => invoke<SpotifyWindow>("get_spotify_window"),
  /** Show the desktop client (where its own settings live): Strata's own is
   *  un-hidden until `hideSpotifyWindow`; the user's is brought forward. */
  showSpotifyWindow: () => invoke<SpotifyWindow>("show_spotify_window"),
  /** Hide Strata's own desktop client again. */
  hideSpotifyWindow: () => invoke<SpotifyWindow>("hide_spotify_window"),
  playDj: () => invoke<void>("play_dj"),
  // Spotify page view: a real open.spotify.com page as a child webview inside
  // our window, cropped to its centre panel (src-tauri/src/spotify_view.rs).
  /** Create on first use, else navigate; then place, show and focus. */
  showSpotifyView: (page: SpotifyPage, rect: ViewRect) =>
    invoke<void>("show_spotify_view", { page, rect }),
  setSpotifyViewBounds: (rect: ViewRect) => invoke<void>("set_spotify_view_bounds", { rect }),
  /** Hide now; suspended shortly after. */
  hideSpotifyView: () => invoke<void>("hide_spotify_view"),
  /** With the panel closed: visit `pages` (artist/album/playlist, at most
   *  3) in the hidden view at `rect`, resting on the last. A no-op while
   *  the panel is open, or when it already rests there. */
  preloadSpotifyView: (pages: SpotifyPage[], rect: ViewRect) =>
    invoke<void>("preload_spotify_view", { pages, rect }),
  /** The user is about to open `page` (the panel closed): Strata's own
   *  desktop client routes there now, out of sight. A no-op on the web view. */
  warmSpotifyView: (page: SpotifyPage, rect: ViewRect) =>
    invoke<void>("warm_spotify_view", { page, rect }),
  /** The window was minimized or hidden: the view closes a minute later
   *  unless something wants it first. */
  releaseSpotifyView: () => invoke<void>("release_spotify_view"),

  // library
  // Listings page from a raw `offset` and report where the next page starts.
  getMyPlaylists: (limit?: number, offset?: number) =>
    invoke<Page<PlaylistSummary>>("get_my_playlists", { limit, offset }),
  getPlaylistTracks: (playlistId: string, limit?: number, offset?: number) =>
    invoke<PlaylistTracks>("get_playlist_tracks", { playlistId, limit, offset }),
  getSavedTracks: (limit?: number) => invoke<Track[]>("get_saved_tracks", { limit }),
  getSavedAlbums: (limit?: number, offset?: number) =>
    invoke<Page<AlbumFull>>("get_saved_albums", { limit, offset }),

  // lyrics
  getLyrics: (
    trackName: string,
    artistName: string,
    albumName: string,
    durationMs: number,
    explicit: boolean,
    remembered?: RememberedLyrics,
  ) =>
    invoke<Lyrics | null>("get_lyrics", {
      trackName,
      artistName,
      albumName,
      durationMs,
      explicit,
      remembered,
    }),
  getLyricsVersions: (
    trackName: string,
    artistName: string,
    albumName: string,
    durationMs: number,
    explicit: boolean,
  ) =>
    invoke<LyricsVersionInfo[]>("get_lyrics_versions", {
      trackName,
      artistName,
      albumName,
      durationMs,
      explicit,
    }),
};

/** The page's close button, or ESC inside the page (the page owns the
 *  keyboard while shown, so the app's own ESC never fires). */
export function onSpotifyViewClose(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://close", () => cb());
}

/** The mouse's back button (or Alt+←) inside the embedded page, once the
 *  page has nothing of its own to go back to: Strata's overlay back. */
export function onSpotifyViewBack(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://back", () => cb());
}

/** The mouse's forward button (or Alt+→) inside the embedded page. */
export function onSpotifyViewForward(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://forward", () => cb());
}

/** Ctrl+K inside the embedded page. */
export function onSpotifyViewSearch(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://search", () => cb());
}

/** The page's own search box searched (trimmed; "" = the browse page). */
export function onSpotifyViewQuery(cb: (query: string) => void): Promise<UnlistenFn> {
  return listen<string>("spotify-view://query", (e) => cb(e.payload));
}

/** What a play control in a page the desktop client shows played (it plays
 *  there itself: desktop_view.rs): the page's path (as the client has it,
 *  decoded), whether it was a row's, and that row's track or episode URI
 *  when the page knows it. */
export type SpotifyViewPlayed = { path: string; row: boolean; uri: string | null; library?: boolean };

/** A play control in a page the desktop client shows started something. */
export function onSpotifyViewPlayed(cb: (played: SpotifyViewPlayed) => void): Promise<UnlistenFn> {
  return listen<SpotifyViewPlayed>("spotify-view://played", (e) => cb(e.payload));
}

/** A play control used inside the embedded page. */
export function onSpotifyViewPlay(cb: (play: SpotifyViewPlay) => void): Promise<UnlistenFn> {
  return listen<SpotifyViewPlay>("spotify-view://play", (e) => cb(e.payload));
}

/** Subscribe to authoritative playback snapshots from the sync loop. */
export function onPlaybackEvent(
  cb: (ev: PlaybackEvent) => void,
): Promise<UnlistenFn> {
  return listen<PlaybackEvent>("playback://state", (e) => cb(e.payload));
}

/** Subscribe to `ensure_spotify_ready`'s progress while it runs. */
export function onConnectProgress(cb: (p: ConnectProgress) => void): Promise<UnlistenFn> {
  return listen<ConnectProgress>("spotify://connect", (e) => cb(e.payload));
}
