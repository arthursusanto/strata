// Synthetic, offline app fixture. Loaded ONLY by tests/browser/run.mjs's Vite plugin
// (it replaces src/main.tsx). Exposes `window.audit` for cases to drive/inspect.
import React from "react";
import { createRoot } from "react-dom/client";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-serif/400-italic.css";
import "@fontsource/ibm-plex-serif/500-italic.css";
import "../../src/styles/global.css";

const art = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"><rect width="640" height="640" fill="#12455b"/><circle cx="320" cy="320" r="210" fill="#246581"/><text x="320" y="345" text-anchor="middle" fill="white" font-size="70">AUDIT</text></svg>');
const album = { id: "AuditAlbum", name: "Synthetic Album", images: [{ url: art, width: 640, height: 640 }] };
const tracks = Array.from({ length: 75 }, (_, i) => ({
  id: `AuditTrack${i}`, uri: `spotify:track:AuditTrack${i}`, name: `Synthetic Song ${i}`,
  artists: [{ id: "ArtistFirst", name: "First Artist" }, { id: "ArtistSecond", name: "Second Artist" }],
  album, duration_ms: 180000, explicit: false,
}));
const devices = [
  { id: "device1", name: "Audit Computer", device_type: "Computer", is_active: true, volume_percent: 50, is_restricted: false, supports_volume: true, is_this_computer: true },
  { id: "device2", name: "Audit Speaker", device_type: "Speaker", is_active: false, volume_percent: 50, is_restricted: false, supports_volume: true, is_this_computer: false },
];
const playback = { item: tracks[0], device: devices[0], is_playing: false, progress_ms: 30000, shuffle_state: false, repeat_state: "off", context: null, disallows: null };
const playlists = [{ id: "AuditPlaylist", uri: "spotify:playlist:AuditPlaylist", name: "Synthetic Private Playlist", images: album.images, owner: { display_name: "Audit User" }, tracks: { total: 75 } }];
const fixture = {
  tracks, playback, devices, playlists, calls: [] as { cmd: string; args: any }[],
  /** Saved albums (get_saved_albums); empty unless a case adds some. */
  albums: [] as any[],
  fail: {} as Record<string, boolean>, delays: {} as Record<string, number>,
  /** Per-command page-size cap for the paged listings (get_my_playlists,
   *  get_saved_albums, get_playlist_tracks): exercises "Show more". */
  limits: {} as Record<string, number>,
  lyrics: { synced: true, word_synced: false, source: "lrclib", version: { provider: "lrclib", id: "1001", fingerprint: "a1a1a1a1a1a1a1a1" }, lines: Array.from({ length: 12 }, (_, i) => ({ time_ms: i * 10000, text: `Synthetic lyric line ${i}`, words: null })) } as any,
  /** get_lyrics_versions' answer (the version picker). */
  lyricsVersions: [] as any[],
  /** Lyrics per fingerprint: get_lyrics serves the entry for a pinned
   *  remembered version (a hand pick), like the backend fetching it by id. */
  versionLyrics: {} as Record<string, any>,
  /** get_lyrics' answer to `{ legacy: true }` (a track whose only memory is
   *  an offset from before versions): the old pipeline's pick (`legacy`), a
   *  stand-in (`partial`), or the new pick. Unset: `lyrics`. */
  legacyLyrics: null as any,
  /** Extra get_lyrics delay (ms) per pinned fingerprint, to race picks. */
  versionDelays: {} as Record<string, number>,
  queue: { currently_playing: tracks[0], queue: [tracks[1], tracks[2]] },
  spotifyReady: { ready: true, launched: false, device_name: "Audit Computer", device_id: "device1", message: "Synthetic ready", needs_login: false, premium_required: false } as Record<string, unknown>,
  /** The saved Client ID (null: a fresh machine — first-time setup). */
  clientId: "0123456789abcdef0123456789abcdef" as string | null,
  /** get_session's `reason` while signed out ("auth" | "forbidden"). */
  sessionReason: null as string | null,
  /** start_login rejects with this LoginError ({ kind, message }). */
  loginError: null as { kind: string; message: string } | null,
  /** start_login waits until cancel_login (the browser left open). */
  loginHangs: false,
  /** The desktop client's window (get/show/hide_spotify_window). */
  spotifyWindow: { running: true, managed: true, shown: false },
  /** The context play_context_track reports back (Liked Songs, started as
   *  the user's collection, comes back as a playlist). */
  reportedContext: null as string | null,
  /** What a transfer(play: true) wakes on the device: the account's last
   *  session, resumed (it becomes `playback`). Null: nothing (the session
   *  is gone). */
  transferResumes: null as any,
  /** Strata's own desktop client is there to show Spotify's library (the
   *  backend refuses the library page otherwise, and the app shows its
   *  own library instead). */
  desktopLibrary: false,
};
let cancelPendingLogin: (() => void) | null = null;
/** The stock data, for cases that replaced it and want it back. */
const defaults = { devices, playback, spotifyReady: fixture.spotifyReady };
// Knobs a case needs in place before the app boots (set from an init script,
// see tests/browser/connect.mjs): the same shape as `audit.set`.
Object.assign(fixture, (window as any).auditInit ?? {});
/** A listing page honoring the app's limit/offset and the `limits` cap. */
function pageOf<T>(cmd: string, all: T[], args: any): { items: T[]; total: number; next_offset: number | null } {
  const offset = args?.offset ?? 0;
  const limit = Math.min(args?.limit ?? 50, fixture.limits[cmd] ?? Infinity);
  const items = all.slice(offset, offset + limit);
  const end = offset + items.length;
  return { items, total: all.length, next_offset: end < all.length ? end : null };
}
// Cache TTLs are wall-clock based; cases skew Date.now to expire them.
const realNow = Date.now;
let clockSkew = 0;
Date.now = () => realNow() + clockSkew;
mockWindows("main");
mockIPC(async (cmd, args) => {
  // Recorded as the backend receives them: IPC args travel as JSON, so an
  // undefined field (an optional argument left out) is simply absent.
  fixture.calls.push({ cmd, args: args && JSON.parse(JSON.stringify(args)) });
  // The account a request belongs to is the one signed in when it STARTED
  // (a delayed response must carry that account's data, not the next one's).
  const account = sessionStorage.getItem("audit.account");
  if (fixture.delays[cmd]) await new Promise(r => setTimeout(r, fixture.delays[cmd]));
  if (fixture.fail[cmd]) throw new Error(`Synthetic failure: ${cmd}`);
  switch (cmd) {
    case "get_setup_state": return { has_client_id: fixture.clientId != null };
    case "set_client_id": {
      if (!/^[0-9a-f]{32}$/i.test(args.clientId)) throw new Error("A Client ID is 32 characters, 0–9 and a–f.");
      // A different Client ID ends the session, like the backend.
      if (fixture.clientId != null && fixture.clientId !== args.clientId) sessionStorage.setItem("audit.loggedOut", "1");
      fixture.clientId = args.clientId;
      return;
    }
    case "get_session": return sessionStorage.getItem("audit.loggedOut") ? { logged_in: false, user: null, reason: fixture.sessionReason } : { logged_in: true, user: { id: sessionStorage.getItem("audit.account") ?? "audit", display_name: "Audit User", product: "premium" } };
    case "start_login": {
      if (fixture.clientId == null) throw { kind: "no_client_id", message: "No Spotify Client ID configured" };
      if (fixture.loginHangs) {
        await new Promise<void>((_, reject) => { cancelPendingLogin = () => reject({ kind: "cancelled", message: "login cancelled" }); });
      }
      if (fixture.loginError) throw fixture.loginError;
      sessionStorage.removeItem("audit.loggedOut"); sessionStorage.setItem("audit.account", "audit-next"); return { id: "audit-next", display_name: "Next Audit User", product: "premium" };
    }
    case "cancel_login": cancelPendingLogin?.(); cancelPendingLogin = null; return;
    case "get_spotify_window": return { ...fixture.spotifyWindow };
    case "show_spotify_window": if (fixture.spotifyWindow.managed) fixture.spotifyWindow.shown = true; return { ...fixture.spotifyWindow };
    case "hide_spotify_window": fixture.spotifyWindow.shown = false; return { ...fixture.spotifyWindow };
    // The native logout clears the whole WebView2 profile, which empties this
    // origin's localStorage too — mirror that so the frontend's handling is tested.
    case "logout": sessionStorage.setItem("audit.loggedOut", "1"); localStorage.clear(); return;
    case "get_playback": return sessionStorage.getItem("audit.loggedOut") ? null : fixture.playback;
    case "get_devices": return fixture.devices;
    case "get_queue": return fixture.queue;
    // A fresh array per call (like the real IPC): the cache must not alias
    // the fixture's own list, or a case couldn't change the "server" copy.
    case "get_saved_tracks": return fixture.tracks.slice(0, args?.limit ?? 50);
    case "get_my_playlists": return pageOf(cmd, account === "audit-next" ? [] : fixture.playlists, args);
    case "get_saved_albums": return pageOf(cmd, fixture.albums, args);
    case "get_playlist_tracks": {
      const page = pageOf(cmd, fixture.tracks, args);
      const offset = args?.offset ?? 0;
      return { tracks: page.items, positions: page.items.map((_, i) => offset + i), total: page.total, restricted: false, next_offset: page.next_offset };
    }
    case "get_lyrics": {
      const r = args?.remembered;
      if (r?.legacy) return fixture.legacyLyrics ?? fixture.lyrics;
      const fp = r?.pinned ? r.version.fingerprint : null;
      if (fp && fixture.versionDelays[fp]) await new Promise(res => setTimeout(res, fixture.versionDelays[fp]));
      return (fp && fixture.versionLyrics[fp]) || fixture.lyrics;
    }
    case "get_lyrics_versions": return fixture.lyricsVersions;
    case "play_context_track": return fixture.reportedContext;
    case "transfer_playback": if (args.play && fixture.transferResumes) fixture.playback = fixture.transferResumes; return;
    case "show_spotify_for_login": return;
    case "show_spotify_view":
      if (args?.page?.kind === "library" && !fixture.desktopLibrary) throw new Error("Your Library is shown by Strata's own Spotify only");
      return null;
    case "ensure_spotify_ready": return fixture.spotifyReady;
    default: return null;
  }
}, { shouldMockEvents: true });
const { usePlayerStore, subscribeLyricsProgress, lyricsPositionNow } = await import("../../src/lib/player");
const { useUi } = await import("../../src/ui/store");
const { usePalette } = await import("../../src/ui/palette");
const { useConnect } = await import("../../src/ui/connect");
const { emit } = await import("@tauri-apps/api/event");
const { inkMotion } = await import("../../src/ui/energy");
(window as any).audit = {
  ...fixture, defaults, player: usePlayerStore, ui: useUi, palette: usePalette, connect: useConnect, emit,
  /** The ink's speed and unwrapped phase travel, as last stepped. */
  inkMotion,
  /** The lyric clock the word sweep runs on: subscribe, and read it now. */
  lyricsClock: subscribeLyricsProgress, lyricsNow: lyricsPositionNow,
  snapshot: (patch: any) => usePlayerStore.getState().applySnapshot({ state: { ...fixture.playback, ...patch }, authorized: true }),
  /** Move the wall clock forward (cache TTL expiry without waiting). */
  skewClock: (ms: number) => { clockSkew += ms; },
  /** The commands sent, in order, without the Spotify page view's background
   *  preload/release (SpotifyView.tsx useSpotifyPreload) and hover warming
   *  (`warmOn`), which land on their own clock in the middle of whatever a
   *  case measures. */
  sent: () =>
    fixture.calls
      .map((c) => c.cmd)
      .filter((c) => c !== "preload_spotify_view" && c !== "release_spotify_view" && c !== "warm_spotify_view"),
  /** Replace fixture data the mock reads on later calls (lyrics, devices, spotifyReady, queue…). */
  set: (patch: Partial<typeof fixture>) => Object.assign(fixture, patch),
};
const { default: App } = await import("../../src/App");
createRoot(document.getElementById("root")!).render(<App />);
