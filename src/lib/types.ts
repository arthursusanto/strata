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
  explicit?: boolean;
};

export type Device = {
  id: string | null;
  name: string;
  device_type: string;
  is_active: boolean;
  volume_percent: number | null;
  /** Restricted devices reject every Web API command. */
  is_restricted: boolean;
  /** Spotify reports numeric volume even for devices that refuse to change
   *  it, so this, not `volume_percent`, gates the slider. */
  supports_volume: boolean;
  is_this_computer: boolean;
};

/** `actions.disallows` from GET /me/player. A missing key means allowed. */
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
  disallows: PlaybackDisallows | null;
};

export type Queue = { currently_playing: Track | null; queue: Track[] };

export type Page<T> = { items: T[]; total: number | null; next_offset: number | null };

export type PlaylistTracks = {
  tracks: Track[];
  /** Parallel to `tracks`: the `offset.position` playback wants, stable
   *  across dropped/duplicate rows. */
  positions: number[];
  /** Spotify refuses to LIST this playlist for this app tier (third-party /
   *  editorial playlists in development mode). Playing the context still works. */
  restricted: boolean;
  /** Dev-tier /me/playlists omits it. */
  total: number | null;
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
  /** "forbidden": Spotify refuses this account through this developer app
   *  (not on its user list, or the app's owner lost Premium). */
  reason: "auth" | "forbidden" | null;
};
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
export type SpotifyWindow = {
  running: boolean;
  managed: boolean;
  shown: boolean;
};
export type SpotifyLink = "dashboard" | "download" | "premium";
export type SpotifyReady = {
  /** A usable device is the active target, not merely listed. */
  ready: boolean;
  launched: boolean;
  device_name: string | null;
  device_id: string | null;
  message: string;
  needs_login: boolean;
  premium_required: boolean;
};

/** "protocol": no install was found where Spotify normally lives, so
 *  `spotify:` went to the protocol handler. */
export type SpotifyLaunch = "spawned" | "still_running" | "user_running" | "protocol";

export type ConnectProgress =
  | { stage: "checking" }
  | { stage: "launching"; launch: SpotifyLaunch; this_computer: string | null }
  | { stage: "waiting"; elapsed_ms: number }
  | { stage: "activating"; device: string };

export type LyricWord = { time_ms: number; text: string };
export type LyricLine = {
  time_ms: number | null;
  text: string;
  words: LyricWord[] | null;
  end_ms?: number | null;
};
export type Lyrics = {
  synced: boolean;
  word_synced: boolean;
  lines: LyricLine[];
  source: string;
  /** Found while another provider was failing: a later lookup may find
   *  better. */
  partial?: boolean;
  version: LyricsVersion;
  legacy?: boolean;
};

/** A per-track timing offset belongs to the fingerprint: other timings must
 *  never get it. */
export type LyricsVersion = { provider: string; id: string; fingerprint: string };

export type RememberedLyrics = { version: LyricsVersion; pinned: boolean } | { legacy: true };

export type LyricsVersionInfo = {
  version: LyricsVersion;
  granularity: "word" | "line" | "plain";
  /** The record's recording length minus the track's (s), when known. */
  duration_delta_s: number | null;
  lines: number;
  text_ok: boolean;
};

export type PlaybackEvent = {
  state: PlaybackState | null;
  authorized: boolean;
  session?: "ok" | "unreachable" | "revoked";
  /** `state` is the last good snapshot projected to now (coasting through a
   *  transient failure), not a fresh answer from Spotify. */
  estimated?: boolean;
  staleness_ms?: number | null;
};
