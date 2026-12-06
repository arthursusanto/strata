// Mirrors the Rust models in src-tauri/src/spotify/models.rs and the command
// return shapes. Field names match the JSON exactly (snake_case).

export type Image = { url: string; width: number | null; height: number | null };
export type Artist = { id: string | null; name: string };
export type Album = { id: string | null; name: string; images: Image[] };

export type Track = {
  id: string | null;
  uri: string;
  name: string;
  artists: Artist[];
  album: Album | null;
  duration_ms: number;
  /** Spotify's explicit flag; drives lyric-candidate selection. */
  explicit?: boolean;
};

export type Device = {
  id: string | null;
  name: string;
  device_type: string;
  is_active: boolean;
  volume_percent: number | null;
  /** Spotify: restricted devices reject every Web API command (no transfer,
   *  no transport). Default false when Spotify omits the field. */
  is_restricted: boolean;
  /** Whether volume can be set. Spotify reports numeric volume even for
   *  devices that refuse to change it, so this — not `volume_percent` —
   *  gates the slider. Default true when omitted. */
  supports_volume: boolean;
  /** The Spotify desktop client on this machine: a Computer device named
   *  after it (models.rs `named_after`). Another PC on the account is a
   *  Computer too. */
  is_this_computer: boolean;
};

/** `actions.disallows` from GET /me/player: which transport actions Spotify
 *  currently refuses (e.g. `skipping_prev` in a DJ session). A missing key
 *  means allowed. */
export type PlaybackDisallows = Partial<
  Record<
    | "interrupting_playback"
    | "pausing"
    | "resuming"
    | "seeking"
    | "skipping_next"
    | "skipping_prev"
    | "toggling_repeat_context"
    | "toggling_shuffle"
    | "toggling_repeat_track"
    | "transferring_playback",
    boolean
  >
>;

export type Context = { uri: string; context_type: string | null };

export type RepeatMode = "off" | "context" | "track";

export type PlaybackState = {
  is_playing: boolean;
  progress_ms: number;
  shuffle_state: boolean;
  repeat_state: RepeatMode;
  device: Device | null;
  item: Track | null;
  context: Context | null;
  /** Null when Spotify omits `actions`. */
  disallows: PlaybackDisallows | null;
};

export type Queue = { currently_playing: Track | null; queue: Track[] };

/** One fetched slice of a listing; `next_offset` is null once it ended. */
export type Page<T> = { items: T[]; total: number | null; next_offset: number | null };

export type PlaylistTracks = {
  tracks: Track[];
  /** Each track's raw playlist position (parallel to `tracks`): the value
   *  `offset.position` playback wants, stable across dropped/duplicate rows. */
  positions: number[];
  /** Spotify refuses to LIST this playlist for this app tier (third-party /
   *  editorial playlists in development mode). Playing the context still works. */
  restricted: boolean;
  /** Declared listing total when known (dev-tier /me/playlists omits it). */
  total: number | null;
  /** Raw offset of the next page, null when the listing ended. */
  next_offset: number | null;
};

export type AlbumFull = {
  id: string;
  name: string;
  uri: string;
  images: Image[];
  artists: Artist[];
};
export type PlaylistSummary = {
  id: string;
  name: string;
  uri: string;
  images: Image[];
  owner: { display_name: string | null } | null;
  tracks: { total: number } | null;
};

export type UserProfile = {
  id: string;
  display_name: string | null;
  product: string | null;
  image_url: string | null;
};

export type SetupState = { has_client_id: boolean };
export type SessionState = {
  logged_in: boolean;
  user: UserProfile | null;
  /** "auth" = the session is definitively dead (revoked/denied) — show the
   *  login gate. "forbidden" = Spotify refuses this account through this
   *  developer app (not on its user list, or the app's owner lost Premium).
   *  null/absent = fine or merely transient trouble. */
  reason: "auth" | "forbidden" | null;
};
/** Why `start_login` failed (its rejection value). */
export type LoginError = {
  kind:
    | "cancelled"
    | "no_client_id"
    | "denied"
    | "not_allowed"
    | "invalid_client"
    | "port_busy"
    | "timeout"
    | "network"
    | "browser"
    | "other";
  message: string;
};
/** The Spotify desktop client, as the "Spotify app" toggle shows it. */
export type SpotifyWindow = {
  running: boolean;
  /** Strata launched it (hidden): Strata may hide it again. A Spotify the
   *  user started is only ever brought to the front. */
  managed: boolean;
  /** Strata's own client is on screen (not hidden or minimized). */
  shown: boolean;
};
/** The Spotify pages Strata may open in the browser (a fixed set). */
export type SpotifyLink = "dashboard" | "download" | "premium";
export type SpotifyReady = {
  /** True only when a usable (unrestricted) Connect device is the ACTIVE
   *  target — not merely listed. */
  ready: boolean;
  /** This call started the desktop app itself (hidden and managed: it is
   *  killed with Strata, so it never saves its own volume). */
  launched: boolean;
  device_name: string | null;
  /** The active device's id, when Spotify reports one. */
  device_id: string | null;
  message: string;
  /** Strata's own managed client never registered as a device: most likely
   *  signed out. The UI offers `showSpotifyForLogin`. */
  needs_login: boolean;
  /** Spotify refused the transfer: the account isn't Premium. */
  premium_required: boolean;
};

/** How `ensure_spotify_ready` got the desktop app running when no usable
 *  device was listed: started it hidden ("spawned"), found Strata's own
 *  client from earlier ("still_running") or the user's ("user_running"), or
 *  handed `spotify:` to the protocol handler — no install was found where
 *  Spotify normally lives ("protocol"). */
export type SpotifyLaunch = "spawned" | "still_running" | "user_running" | "protocol";

/** Progress of `ensure_spotify_ready`, on the "spotify://connect" event. */
export type ConnectProgress =
  | { stage: "checking" }
  /** `this_computer`: the device name this machine's desktop client
   *  registers under (models.rs `this_computer`), when known. */
  | { stage: "launching"; launch: SpotifyLaunch; this_computer: string | null }
  /** Since the launch, while the app has not registered as a device yet. */
  | { stage: "waiting"; elapsed_ms: number }
  | { stage: "activating"; device: string };

export type LyricWord = { time_ms: number; text: string };
export type LyricLine = {
  time_ms: number | null;
  text: string;
  // Per-word timings (Enhanced LRC) when available; null = line-level only.
  words: LyricWord[] | null;
  /** When the last word ends (ms), if the source says (Musixmatch does). */
  end_ms?: number | null;
};
export type Lyrics = {
  synced: boolean;
  // True when at least one line has per-word timings (implies synced).
  word_synced: boolean;
  lines: LyricLine[];
  source: string;
  /** Found while another provider was failing (e.g. line timings during a
   *  Musixmatch outage, or a stand-in while the remembered version was
   *  unreachable): a later lookup may find better, so it is cached only
   *  briefly and never remembered. Absent = false. */
  partial?: boolean;
  /** Which record this is (see `get_lyrics` in commands.rs). */
  version: LyricsVersion;
  /** The answer to a `{ legacy: true }` lookup is the version the old (pre-
   *  version) pipeline shows: the track's offset from that time belongs to
   *  it. Absent = false. */
  legacy?: boolean;
};

/** A lyrics record's identity: the provider, that provider's record id, and
 *  a fingerprint of its timings. A per-track timing offset belongs to the
 *  fingerprint: other timings must never get it. */
export type LyricsVersion = { provider: string; id: string; fingerprint: string };

/** Passed back to `get_lyrics`: the version shown last time (`pinned` = a
 *  timing offset or a hand pick depends on it), or `{ legacy: true }` when
 *  all the track has is an offset from before versions existed. */
export type RememberedLyrics = { version: LyricsVersion; pinned: boolean } | { legacy: true };

/** One entry of the version picker (`get_lyrics_versions`), best first. */
export type LyricsVersionInfo = {
  version: LyricsVersion;
  granularity: "word" | "line" | "plain";
  /** The record's recording length minus the track's (s), when known. */
  duration_delta_s: number | null;
  lines: number;
  /** The text passes the explicit/clean checks for the playing edit. */
  text_ok: boolean;
};

// Emitted by the Rust sync loop on the "playback://state" event.
export type PlaybackEvent = {
  state: PlaybackState | null;
  authorized: boolean;
  /** "ok" = Spotify reachable with a valid session; "unreachable" = a
   *  transient failure past the coast window (network, 5xx, rate limit);
   *  "revoked" = the token is definitively dead (invalid_grant / cleared) —
   *  polling cannot fix it, the UI must offer reauthorization. Absent on
   *  events from older backends (treat as "ok" when `authorized`). */
  session?: "ok" | "unreachable" | "revoked";
  /** `state` is the last good snapshot projected to now (coasting through a
   *  transient failure), not a fresh answer from Spotify. */
  estimated?: boolean;
  /** Estimated age of progress_ms on arrival (~poll RTT/2); feeds the
   *  automatic lyric-timing calibration. Absent on coast/error emits. */
  staleness_ms?: number | null;
};
