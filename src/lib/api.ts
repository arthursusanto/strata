// Tauri maps camelCase JS arg keys to the Rust commands' snake_case params.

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

/** In CSS pixels of the main webview (= logical pixels of the window). */
export type ViewRect = { x: number; y: number; width: number; height: number };

export type SpotifyPage =
  | { kind: "artist"; id: string }
  | { kind: "album"; id: string }
  | { kind: "playlist"; id: string }
  | { kind: "liked" }
  | { kind: "search"; query: string } // "" → /search (browse), else /search/{query}
  | { kind: "library" }; // Spotify's own Your Library (the desktop client only)

/** A play control used inside the page never plays there (that would hand
 *  the session to Spotify's web player): it reports what was asked for. */
export type SpotifyViewPlay =
  /** `context` = spotify:(album|playlist|artist):<id>; `track` only for album/playlist. */
  | { action: "context"; context: string; track: string | null; shuffle: boolean }
  | { action: "track"; track: string }
  | { action: "liked"; track: string | null; shuffle: boolean }
  | { action: "toggle" };

/** The backend takes whole milliseconds: a fraction fails the whole command. */
const wholeMs = (ms?: number) => (ms == null ? undefined : Math.max(0, Math.round(ms)));

export const api = {
  getSetupState: () => invoke<SetupState>("get_setup_state"),
  /** A different Client ID than before also ends the session. */
  setClientId: (clientId: string) => invoke<void>("set_client_id", { clientId }),
  /** Rejects with a `LoginError` ({ kind, message }). */
  startLogin: () => invoke<UserProfile>("start_login"),
  cancelLogin: () => invoke<void>("cancel_login"),
  getSession: () => invoke<SessionState>("get_session"),
  logout: () => invoke<void>("logout"),

  getPlayback: () => invoke<PlaybackState | null>("get_playback"),
  getDevices: () => invoke<Device[]>("get_devices"),
  getQueue: () => invoke<Queue>("get_queue"),

  // Starts resolve only once Spotify reports the content playing: a 204
  // alone proves nothing.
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
  playContext: (contextUri: string, offsetPosition?: number, deviceId?: string) =>
    invoke<void>("play_context", { contextUri, offsetPosition, deviceId }),
  /** `deviceId` need not be active. Resolves to the context Spotify reports
   *  for it. */
  playContextTrack: (contextUri: string, trackUri: string, deviceId?: string, positionMs?: number) =>
    invoke<string | null>("play_context_track", { contextUri, trackUri, deviceId, positionMs: wholeMs(positionMs) }),
  /** Started in its own album or show: the desktop client doesn't play a
   *  bare list of tracks. */
  playTrack: (uri: string, deviceId?: string, positionMs?: number) =>
    invoke<void>("play_track", { uri, deviceId, positionMs: wholeMs(positionMs) }),

  ensureSpotifyReady: () => invoke<SpotifyReady>("ensure_spotify_ready"),
  openLink: (link: SpotifyLink) => invoke<void>("open_link", { link }),
  showSpotifyForLogin: () => invoke<void>("show_spotify_for_login"),
  getSpotifyWindow: () => invoke<SpotifyWindow>("get_spotify_window"),
  showSpotifyWindow: () => invoke<SpotifyWindow>("show_spotify_window"),
  hideSpotifyWindow: () => invoke<SpotifyWindow>("hide_spotify_window"),
  playDj: () => invoke<void>("play_dj"),
  showSpotifyView: (page: SpotifyPage, rect: ViewRect) =>
    invoke<void>("show_spotify_view", { page, rect }),
  setSpotifyViewBounds: (rect: ViewRect) => invoke<void>("set_spotify_view_bounds", { rect }),
  hideSpotifyView: () => invoke<void>("hide_spotify_view"),
  /** `pages`: artist/album/playlist, at most 3. A no-op while the panel is
   *  open. */
  preloadSpotifyView: (pages: SpotifyPage[], rect: ViewRect) =>
    invoke<void>("preload_spotify_view", { pages, rect }),
  warmSpotifyView: (page: SpotifyPage, rect: ViewRect) =>
    invoke<void>("warm_spotify_view", { page, rect }),
  releaseSpotifyView: () => invoke<void>("release_spotify_view"),

  getMyPlaylists: (limit?: number, offset?: number) =>
    invoke<Page<PlaylistSummary>>("get_my_playlists", { limit, offset }),
  getPlaylistTracks: (playlistId: string, limit?: number, offset?: number) =>
    invoke<PlaylistTracks>("get_playlist_tracks", { playlistId, limit, offset }),
  getSavedTracks: (limit?: number) => invoke<Track[]>("get_saved_tracks", { limit }),
  getSavedAlbums: (limit?: number, offset?: number) =>
    invoke<Page<AlbumFull>>("get_saved_albums", { limit, offset }),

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

/** The page owns the keyboard while shown, so the app's own ESC never fires. */
export function onSpotifyViewClose(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://close", () => cb());
}

export function onSpotifyViewBack(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://back", () => cb());
}

export function onSpotifyViewForward(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://forward", () => cb());
}

export function onSpotifyViewSearch(cb: () => void): Promise<UnlistenFn> {
  return listen("spotify-view://search", () => cb());
}

export function onSpotifyViewQuery(cb: (query: string) => void): Promise<UnlistenFn> {
  return listen<string>("spotify-view://query", (e) => cb(e.payload));
}

export type SpotifyViewPlayed = { path: string; row: boolean; uri: string | null; library?: boolean };

export function onSpotifyViewPlayed(cb: (played: SpotifyViewPlayed) => void): Promise<UnlistenFn> {
  return listen<SpotifyViewPlayed>("spotify-view://played", (e) => cb(e.payload));
}

export function onSpotifyViewPlay(cb: (play: SpotifyViewPlay) => void): Promise<UnlistenFn> {
  return listen<SpotifyViewPlay>("spotify-view://play", (e) => cb(e.payload));
}

export function onPlaybackEvent(
  cb: (ev: PlaybackEvent) => void,
): Promise<UnlistenFn> {
  return listen<PlaybackEvent>("playback://state", (e) => cb(e.payload));
}

export function onConnectProgress(cb: (p: ConnectProgress) => void): Promise<UnlistenFn> {
  return listen<ConnectProgress>("spotify://connect", (e) => cb(e.payload));
}
