//! Tauri commands — the bridge the React frontend calls via `invoke(...)`.
//! Each maps our internal `Error` to a `String` for a clean JS boundary.
//! Mutating playback commands `nudge()` the sync loop so the UI reconciles fast.

use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::sync::SyncState;
use crate::{auth, config, lyrics, platform, spotify};

/// The Spotify AI DJ. It has no Web API, so it can only be started by handing
/// this URI to the desktop client via the OS protocol handler.
pub(crate) const DJ_URI: &str = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";

// --- Setup / auth -----------------------------------------------------------

#[derive(Serialize)]
pub struct SetupState {
    pub has_client_id: bool,
}

#[tauri::command]
pub fn get_setup_state() -> SetupState {
    SetupState {
        has_client_id: config::client_id().is_some(),
    }
}

/// Save the Client ID. A different one than before also ends the session:
/// its tokens belong to the old developer app (a refresh would keep using
/// it), so the next step is signing in through the new one.
#[tauri::command]
pub async fn set_client_id(client_id: String) -> Result<(), String> {
    let id = client_id.trim();
    if !config::is_valid_client_id(id) {
        return Err("A Client ID is 32 characters, 0–9 and a–f.".into());
    }
    let changed = config::client_id().is_some_and(|old| old != id);
    config::set_client_id(id).map_err(|e| e.to_string())?;
    if changed {
        auth::logout().await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Why a login failed, for the connection page to explain: `kind` is one of
/// `cancelled`, `no_client_id`, `denied` (Cancel pressed on Spotify's page),
/// `not_allowed` (the account may not use this developer app), `invalid_client`,
/// `port_busy`, `timeout`, `network`, `browser`, `other`; `message` is the raw text.
#[derive(Serialize, Debug, PartialEq)]
pub struct LoginError {
    pub kind: &'static str,
    pub message: String,
}

fn login_error(e: &crate::error::Error) -> LoginError {
    use crate::error::Error;
    let kind = match e {
        Error::Cancelled => "cancelled",
        Error::AuthDenied(code) if code == "access_denied" => "denied",
        // A development-mode app answers 403 for an account that isn't on
        // its user list (or whose owner lost Premium) — already at `GET /me`.
        Error::Status(403, _) => "not_allowed",
        Error::OAuth { error, .. } if error == "invalid_client" => "invalid_client",
        Error::PortInUse(_) => "port_busy",
        Error::Timeout => "timeout",
        Error::Http(_) => "network",
        Error::Browser(_) => "browser",
        _ => "other",
    };
    LoginError {
        kind,
        message: e.to_string(),
    }
}

#[tauri::command]
pub async fn start_login(state: State<'_, SyncState>) -> Result<spotify::UserProfile, LoginError> {
    let client_id = config::client_id().ok_or(LoginError {
        kind: "no_client_id",
        message: "No Spotify Client ID configured".into(),
    })?;
    let session = auth::run_login_flow(&client_id)
        .await
        .map_err(|e| login_error(&e))?;

    let profile = spotify::get_me().await;
    // A cancel that landed after the tokens were stored still wins: the
    // stored login is discarded, not merely unreported. So does a profile
    // that won't load: a login that failed leaves no session behind (an
    // account the app refuses would otherwise stay "signed in").
    if auth::generation() != session {
        auth::discard_login(session).await;
        return Err(login_error(&crate::error::Error::Cancelled));
    }
    let profile = match profile {
        Ok(p) => p,
        Err(e) => {
            auth::discard_login(session).await;
            return Err(login_error(&e));
        }
    };
    state.nudge(); // start polling playback right away
    Ok(profile)
}

/// Abort a pending `start_login` (frees the callback port immediately).
#[tauri::command]
pub fn cancel_login() {
    auth::cancel_login();
}

#[derive(Serialize)]
pub struct SessionState {
    pub logged_in: bool,
    pub user: Option<spotify::UserProfile>,
    /// `"auth"` = the session is definitively dead (token revoked/denied) —
    /// the UI should show the login gate. `"forbidden"` = Spotify refuses
    /// this account through this developer app (403 on `GET /me`: not on a
    /// development-mode app's user list, or its owner lost Premium). `None`
    /// on success; transient trouble (network, 5xx) is returned as Err so
    /// the UI can coast.
    pub reason: Option<&'static str>,
}

/// Token-endpoint outcomes that mean "this session will never work again"
/// (vs. a transient failure worth coasting through): the endpoint rejected the
/// grant itself, or the user denied authorization. 5xx, rate limits, network
/// errors, and non-OAuth 4xx bodies (a proxy's 401 page, say) are transient.
fn is_fatal_token_error(e: &crate::error::Error) -> bool {
    use crate::error::Error;
    matches!(e, Error::OAuth { .. } | Error::AuthDenied(_))
}

/// API outcomes that mean the same for a call made with a valid-looking token:
/// additionally, `/me` still answering 401 after the one refresh-and-retry.
fn is_fatal_auth(e: &crate::error::Error) -> bool {
    use crate::error::Error;
    is_fatal_token_error(e) || matches!(e, Error::Status(401, _))
}

#[cfg(test)]
mod session_classification {
    use super::{is_fatal_auth, is_fatal_token_error};
    use crate::error::Error;

    #[test]
    fn bare_401_from_the_token_endpoint_is_transient() {
        // `token_error` yields `Status(401, …)` for a 401 whose body is not an
        // OAuth error (a proxy challenge): not a verdict on the session.
        assert!(!is_fatal_token_error(&Error::Status(401, "<html>".into())));
    }

    #[test]
    fn token_endpoint_5xx_is_transient() {
        assert!(!is_fatal_auth(&Error::Status(503, "unavailable".into())));
    }

    #[test]
    fn invalid_grant_is_fatal() {
        assert!(is_fatal_auth(&Error::OAuth {
            status: 400,
            error: "invalid_grant".into(),
            description: None,
        }));
    }

    #[tokio::test]
    async fn network_error_is_transient() {
        // A builder error: nothing is sent.
        let e = reqwest::Client::new()
            .get("not a url")
            .send()
            .await
            .unwrap_err();
        assert!(!is_fatal_auth(&Error::Http(e)));
    }

    #[test]
    fn unauthorized_after_retry_is_fatal() {
        assert!(is_fatal_auth(&Error::Status(401, String::new())));
    }

    #[test]
    fn rate_limit_is_transient() {
        assert!(!is_fatal_auth(&Error::RateLimited(5)));
    }
}

#[tauri::command]
pub async fn get_session() -> Result<SessionState, String> {
    let dead = SessionState {
        logged_in: false,
        user: None,
        reason: Some("auth"),
    };
    match auth::valid_access_token().await {
        Ok(Some(_)) => match spotify::get_me().await {
            Ok(user) => Ok(SessionState {
                logged_in: true,
                user: Some(user),
                reason: None,
            }),
            Err(e) if is_fatal_auth(&e) => Ok(dead),
            Err(crate::error::Error::Status(403, _)) => Ok(SessionState {
                logged_in: false,
                user: None,
                reason: Some("forbidden"),
            }),
            Err(e) => Err(e.to_string()),
        },
        // No stored tokens (or an invalid_grant already cleared them).
        Ok(None) => Ok(SessionState {
            logged_in: false,
            user: None,
            reason: None,
        }),
        Err(e) if is_fatal_token_error(&e) => Ok(dead),
        Err(e) => Err(e.to_string()),
    }
}

/// Drop the API session *and* the embedded Spotify web session: the Spotify
/// page view's login (`sp_dc`/`sp_key` in the shared WebView2 profile) would
/// otherwise outlive the account it belongs to. Both boundaries are attempted
/// even if the first fails.
#[tauri::command]
pub async fn logout(app: AppHandle) -> Result<(), String> {
    let result = auth::logout().await;
    crate::spotify_view::clear_web_session(&app).await;
    result.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_platform() -> String {
    platform::adapter().name().to_string()
}

// --- Playback (read) --------------------------------------------------------

#[tauri::command]
pub async fn get_playback() -> Result<Option<spotify::PlaybackState>, String> {
    spotify::get_playback().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_devices() -> Result<Vec<spotify::Device>, String> {
    spotify::get_devices().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_queue() -> Result<spotify::Queue, String> {
    spotify::get_queue().await.map_err(|e| e.to_string())
}

// --- Playback (transport) ---------------------------------------------------

/// Run a mutating spotify call, then nudge the sync loop on success.
macro_rules! transport {
    ($state:expr, $call:expr) => {{
        let value = $call.await.map_err(|e: crate::error::Error| e.to_string())?;
        $state.nudge();
        Ok(value)
    }};
}

#[tauri::command]
pub async fn resume(state: State<'_, SyncState>) -> Result<(), String> {
    transport!(state, spotify::resume())
}

#[tauri::command]
pub async fn resume_confirmed(state: State<'_, SyncState>) -> Result<(), String> {
    transport!(state, spotify::resume_confirmed())
}

#[tauri::command]
pub async fn pause(state: State<'_, SyncState>) -> Result<(), String> {
    transport!(state, spotify::pause())
}

#[tauri::command]
pub async fn next_track(state: State<'_, SyncState>) -> Result<(), String> {
    transport!(state, spotify::next_track())
}

#[tauri::command]
pub async fn previous_track(state: State<'_, SyncState>) -> Result<(), String> {
    transport!(state, spotify::previous_track())
}

#[tauri::command]
pub async fn seek(state: State<'_, SyncState>, position_ms: u64) -> Result<(), String> {
    transport!(state, spotify::seek(position_ms))
}

#[tauri::command]
pub async fn set_volume(state: State<'_, SyncState>, percent: u32) -> Result<(), String> {
    transport!(state, spotify::set_volume(percent))
}

#[tauri::command]
pub async fn set_shuffle(state: State<'_, SyncState>, enabled: bool) -> Result<(), String> {
    transport!(state, spotify::set_shuffle(enabled))
}

#[tauri::command]
pub async fn set_repeat(state: State<'_, SyncState>, mode: String) -> Result<(), String> {
    transport!(state, spotify::set_repeat(&mode))
}

#[tauri::command]
pub async fn transfer_playback(
    state: State<'_, SyncState>,
    device_id: String,
    play: bool,
) -> Result<(), String> {
    transport!(state, spotify::transfer(&device_id, play))
}

#[tauri::command]
pub async fn add_to_queue(state: State<'_, SyncState>, uri: String) -> Result<(), String> {
    transport!(state, spotify::add_to_queue(&uri))
}

#[tauri::command]
pub async fn play_context(
    state: State<'_, SyncState>,
    context_uri: String,
    offset_position: Option<u32>,
    device_id: Option<String>,
) -> Result<(), String> {
    transport!(
        state,
        spotify::play_context(&context_uri, offset_position, device_id.as_deref())
    )
}

/// Returns the context Spotify reports for what started (see
/// [`spotify::play_context_track`]).
#[tauri::command]
pub async fn play_context_track(
    state: State<'_, SyncState>,
    context_uri: String,
    track_uri: String,
    device_id: Option<String>,
    position_ms: Option<u64>,
) -> Result<Option<String>, String> {
    transport!(
        state,
        spotify::play_context_track(&context_uri, &track_uri, device_id.as_deref(), position_ms)
    )
}

#[tauri::command]
pub async fn play_track(
    state: State<'_, SyncState>,
    uri: String,
    device_id: Option<String>,
    position_ms: Option<u64>,
) -> Result<(), String> {
    transport!(state, spotify::play_track(&uri, device_id.as_deref(), position_ms))
}

// --- Library -----------------------------------------------------------------

#[tauri::command]
pub async fn get_my_playlists(
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<spotify::Page<spotify::PlaylistSummary>, String> {
    spotify::my_playlists(limit.unwrap_or(50), offset.unwrap_or(0))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_playlist_tracks(
    playlist_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<spotify::PlaylistTracks, String> {
    spotify::playlist_tracks(&playlist_id, limit.unwrap_or(1000), offset.unwrap_or(0))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_saved_tracks(limit: Option<u32>) -> Result<Vec<spotify::Track>, String> {
    spotify::saved_tracks(limit.unwrap_or(50))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn get_saved_albums(
    limit: Option<u32>,
    offset: Option<u32>,
) -> Result<spotify::Page<spotify::AlbumFull>, String> {
    spotify::saved_albums(limit.unwrap_or(50), offset.unwrap_or(0))
        .await
        .map_err(|e| e.to_string())
}

// --- Spotify process management (Phase 2) -----------------------------------

#[derive(Serialize)]
pub struct SpotifyReady {
    /// True only when a usable (unrestricted) device is the ACTIVE target —
    /// confirmed, not merely listed.
    pub ready: bool,
    /// True if this call started the desktop app itself (hidden and managed:
    /// it is killed with Strata, so it never saves its own volume). A Spotify
    /// that was already running, or one handed to the protocol handler, is
    /// not "launched".
    pub launched: bool,
    pub device_name: Option<String>,
    /// The active device's id, when Spotify reports one.
    pub device_id: Option<String>,
    pub message: String,
    /// Strata's own managed client never registered as a device — most likely
    /// it is signed out. The UI offers `show_spotify_for_login`.
    pub needs_login: bool,
    /// Spotify refused to hand playback to a device because the account
    /// isn't Premium (`PREMIUM_REQUIRED`): no retry will change that.
    pub premium_required: bool,
}

/// Progress of `ensure_spotify_ready`, emitted on [`CONNECT_EVENT`] so the
/// connection screen can show what is happening while the call runs.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(tag = "stage", rename_all = "snake_case")]
enum ConnectProgress {
    /// Reading the device list.
    Checking,
    /// Nothing usable was listed, so the desktop app was started (or found
    /// already running) — `launch` says which. `this_computer` is the device
    /// name this machine's client registers under ([`spotify::this_computer`]): the
    /// frontend restores the volume of a client Strata launched on that
    /// device only.
    Launching {
        launch: platform::Launch,
        this_computer: Option<String>,
    },
    /// Waiting for the app to register as a Connect device.
    Waiting { elapsed_ms: u64 },
    /// Making `device` the active playback target.
    Activating { device: String },
}

pub const CONNECT_EVENT: &str = "spotify://connect";

fn progress(app: &AppHandle, p: ConnectProgress) {
    let _ = app.emit(CONNECT_EVENT, p);
}

/// The answer when the launched app never registered as a device. Only
/// Strata's own client can be shown for a sign-in (`show_spotify_for_login`
/// re-shows what Strata hid), so only then is the login handoff offered.
fn timed_out(launch: platform::Launch) -> SpotifyReady {
    use platform::Launch;
    let (message, needs_login) = match launch {
        Launch::Spawned | Launch::StillRunning => (
            "Spotify was launched but didn't connect in time. Make sure you're logged into the Spotify desktop app.",
            true,
        ),
        Launch::UserRunning => (
            "Spotify is open but didn't connect in time. Make sure it's signed in.",
            false,
        ),
        Launch::Protocol => (
            "Couldn't find the Spotify desktop app. Install it from spotify.com, then retry.",
            false,
        ),
    };
    SpotifyReady {
        ready: false,
        launched: launch == Launch::Spawned,
        device_name: None,
        device_id: None,
        message: message.into(),
        needs_login,
        premium_required: false,
    }
}

/// What `ensure_spotify_ready` should do about a device list. Restricted
/// devices reject every Web API command, so they never count.
enum Target<'a> {
    /// A usable device is already active — never steal a valid target.
    Active(&'a spotify::Device),
    /// Nothing usable is active; make this one (the desktop app first) active.
    Transfer(&'a spotify::Device),
    /// Nothing usable at all.
    None,
}

fn pick_device(devices: &[spotify::Device]) -> Target<'_> {
    let usable = || devices.iter().filter(|d| !d.is_restricted);
    if let Some(d) = usable().find(|d| d.is_active) {
        return Target::Active(d);
    }
    // A transfer needs an id; Spotify omits it for some devices. Another PC
    // signed in to the account is a Computer too: this machine's comes first.
    // A web player is never transferred to (`Device::is_web_player`): with
    // only one listed, the desktop app is launched instead.
    let transferable = || usable().filter(|d| d.id.is_some() && !d.is_web_player());
    match transferable()
        .find(|d| d.is_this_computer)
        .or_else(|| transferable().find(|d| d.device_type.eq_ignore_ascii_case("computer")))
        .or_else(|| transferable().next())
    {
        Some(d) => Target::Transfer(d),
        None => Target::None,
    }
}

/// A transfer that failed or never took.
struct ActivateError {
    message: String,
    premium_required: bool,
}

impl From<String> for ActivateError {
    fn from(message: String) -> Self {
        ActivateError {
            message,
            premium_required: false,
        }
    }
}

/// Spotify's answer to a player command on a Free account.
fn is_premium_required(e: &crate::error::Error) -> bool {
    matches!(e, crate::error::Error::Status(403, body) if body.contains("PREMIUM_REQUIRED"))
}

/// Make the best usable device in `devices` the active target. `Ok(Some)`
/// is the device confirmed active, `Ok(None)` means nothing usable exists,
/// `Err` carries the message for a transfer that failed or never took.
async fn activate(
    app: &AppHandle,
    devices: &[spotify::Device],
) -> Result<Option<spotify::Device>, ActivateError> {
    let device = match pick_device(devices) {
        Target::Active(d) => return Ok(Some(d.clone())),
        Target::Transfer(d) => d,
        Target::None => return Ok(None),
    };
    let Some(id) = device.id.as_deref() else {
        return Ok(None);
    };
    progress(
        app,
        ConnectProgress::Activating {
            device: device.name.clone(),
        },
    );
    // Transfer without starting playback.
    spotify::transfer(id, false)
        .await
        .map_err(|e| ActivateError {
            premium_required: is_premium_required(&e),
            message: if is_premium_required(&e) {
                "Spotify only lets apps control playback on Premium accounts.".into()
            } else {
                format!("Couldn't activate Spotify on {}: {e}", device.name)
            },
        })?;
    // Spotify acknowledges a transfer before the client has actually taken
    // over; a device that never shows up active is not a usable target.
    for _ in 0..4 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let Ok(after) = spotify::get_devices().await else {
            continue;
        };
        if let Some(d) = after
            .iter()
            .find(|d| d.id.as_deref() == Some(id) && d.is_active && !d.is_restricted)
        {
            return Ok(Some(d.clone()));
        }
    }
    Err(format!(
        "Spotify on {} didn't become the active device. Pick it from the device menu.",
        device.name
    )
    .into())
}

/// Ensure a usable Spotify device is the active target: if none exists,
/// launch the desktop app and wait (up to ~20s) for it to register, then
/// activate whatever registered and confirm it took. Progress is emitted on
/// [`CONNECT_EVENT`] as it goes.
#[tauri::command]
pub async fn ensure_spotify_ready(
    app: AppHandle,
    state: State<'_, SyncState>,
) -> Result<SpotifyReady, String> {
    progress(&app, ConnectProgress::Checking);
    let devices = spotify::get_devices().await.map_err(|e| e.to_string())?;
    let mut launched = false;
    let devices = if matches!(pick_device(&devices), Target::None) {
        let launch = platform::adapter()
            .launch_spotify()
            .map_err(|e| e.to_string())?;
        launched = launch == platform::Launch::Spawned;
        progress(
            &app,
            ConnectProgress::Launching {
                launch,
                this_computer: spotify::this_computer(),
            },
        );

        // Poll until the freshly-launched app shows up as a Connect device.
        // Transient errors are expected right after launch (Spotify's backend
        // can 502 while the client registers) — skip them, don't abort.
        let started = Instant::now();
        let mut found = None;
        for _ in 0..14 {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            progress(
                &app,
                ConnectProgress::Waiting {
                    elapsed_ms: started.elapsed().as_millis() as u64,
                },
            );
            let Ok(devices) = spotify::get_devices().await else {
                continue;
            };
            if !matches!(pick_device(&devices), Target::None) {
                found = Some(devices);
                break;
            }
        }

        // Bring our window back to the front (best-effort — Windows may keep
        // Spotify foreground due to focus-stealing prevention).
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_focus();
        }

        match found {
            Some(devices) => devices,
            None => return Ok(timed_out(launch)),
        }
    } else {
        devices
    };

    // Only the managed desktop client registering means the login handoff is
    // over; the user's phone showing up must not re-hide a client that is
    // still on its sign-in screen. Spotify names a desktop device after the
    // machine, so a Computer device carrying this machine's name is it (a
    // renamed one simply keeps the login handoff visible until the user hides
    // it).
    if devices.iter().any(|d| d.is_this_computer) {
        platform::resume_managed_hiding();
    }
    state.nudge();
    let (ready, device, message, premium_required) = match activate(&app, &devices).await {
        Ok(Some(d)) => {
            let message = if launched {
                format!("Spotify started on {}.", d.name)
            } else {
                format!("Spotify is ready on {}.", d.name)
            };
            (true, Some(d), message, false)
        }
        Ok(None) => (false, None, "No usable Spotify device is available.".into(), false),
        Err(e) => (false, None, e.message, e.premium_required),
    };
    Ok(SpotifyReady {
        ready,
        launched,
        device_name: device.as_ref().map(|d| d.name.clone()),
        device_id: device.and_then(|d| d.id),
        message,
        needs_login: false,
        premium_required,
    })
}

/// The pages the frontend may open in the browser, by name. A fixed set: the
/// frontend can't name a URL, and anything else fails to deserialize.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Link {
    /// The Spotify developer dashboard (create the app, find the Client ID).
    Dashboard,
    /// Spotify's desktop app download page.
    Download,
    /// Spotify Premium (playback control needs it).
    Premium,
}

impl Link {
    fn url(self) -> &'static str {
        match self {
            Link::Dashboard => "https://developer.spotify.com/dashboard",
            Link::Download => "https://www.spotify.com/download/",
            Link::Premium => "https://www.spotify.com/premium/",
        }
    }
}

/// Open one of the allowlisted Spotify pages in the default browser.
#[tauri::command]
pub fn open_link(link: Link) -> Result<(), String> {
    webbrowser::open(link.url()).map_err(|e| e.to_string())
}

/// Un-hide the managed desktop app so the user can log in to it, and stop
/// re-hiding it until a device registers (`ensure_spotify_ready`).
#[tauri::command]
pub async fn show_spotify_for_login() {
    // The client is the user's to see: out of Strata's window first.
    #[cfg(windows)]
    crate::desktop_view::release_then(platform::show_spotify_for_login).await;
    #[cfg(not(windows))]
    platform::show_spotify_for_login();
}

// The three window commands below are `async`: they run off the main thread,
// because showing or hiding another process's window can block on it.

/// Whether a Spotify desktop client runs, whether it is Strata's own (which
/// Strata may hide), and whether its window is on screen.
#[tauri::command(async)]
pub fn get_spotify_window() -> platform::SpotifyWindow {
    platform::spotify_window()
}

/// Show the Spotify desktop client, where its own settings (audio quality,
/// normalization…) live: Strata's own is un-hidden and kept visible until
/// `hide_spotify_window`; one the user started is brought to the front.
#[tauri::command]
pub async fn show_spotify_window() -> Result<platform::SpotifyWindow, String> {
    // Shown as itself, out of Strata's window (desktop_view.rs).
    #[cfg(windows)]
    let shown = crate::desktop_view::release_then(platform::show_spotify).await;
    #[cfg(not(windows))]
    let shown = platform::show_spotify();
    shown.map_err(|e| e.to_string())
}

/// Tuck Strata's own Spotify away again. Leaves a user-started one alone.
#[tauri::command(async)]
pub fn hide_spotify_window() -> platform::SpotifyWindow {
    platform::hide_spotify()
}

/// Start the AI DJ by deep-linking the desktop client (no Web API exists for it).
#[tauri::command]
pub async fn play_dj(state: State<'_, SyncState>) -> Result<(), String> {
    platform::adapter()
        .open_uri(DJ_URI)
        .map_err(|e| e.to_string())?;
    state.nudge();
    Ok(())
}

// --- Lyrics -----------------------------------------------------------------

/// IPC contract (the frontend relies on these three outcomes exactly):
/// - `Ok(Some(lyrics))` — found. `lyrics.version` = `{ provider, id,
///   fingerprint }`, the record's identity: remember it per track and pass it
///   back as `remembered`. `lyrics.partial` = found while a provider was
///   failing (say, lrclib line timings while Musixmatch's word timings were
///   unreachable, or a stand-in while the remembered record was
///   unreachable): cache it only briefly, a later lookup may do better, and
///   never let it replace the remembered version.
/// - `Ok(None)` — authoritative not-found: the providers answered and nothing
///   matched. Cacheable (the backend already holds it for a bounded TTL).
/// - `Err(message)` — transient provider failure (transport, timeout, 5xx,
///   rate limit) with nothing found. Nothing is cached, so the frontend should
///   not cache it either and may retry. The message never contains
///   credentials or request URLs.
///
/// `remembered` = `{ version, pinned }`: the version shown last time. Pinned
/// (a timing calibration or a hand pick depends on it) it comes back while it
/// exists; unpinned it is kept unless something strictly finer that passes
/// the explicit/clean text checks appears. A returned version with another
/// fingerprint means it is gone (or was replaced): an offset calibrated
/// against it must not be applied.
///
/// `remembered` = `{ legacy: true }`: only a timing offset from before
/// versions existed. It was calibrated against what the old pipeline showed;
/// that version comes back with `lyrics.legacy` set, and the offset belongs
/// to it. Anything else complete (`legacy` false) means the old pipeline has
/// nothing timed for the track: the offset applies to nothing. A partial
/// answer is a stand-in (the old pick couldn't be determined).
#[tauri::command]
pub async fn get_lyrics(
    track_name: String,
    artist_name: String,
    album_name: String,
    duration_ms: u64,
    explicit: bool,
    remembered: Option<lyrics::Memory>,
) -> Result<Option<lyrics::Lyrics>, String> {
    let q = lyrics::Query {
        track: &track_name,
        artist: &artist_name,
        album: &album_name,
        duration_ms,
        explicit,
    };
    lyrics::fetch(&q, remembered.as_ref())
        .await
        .map_err(|e| e.to_string())
}

/// The version picker: every distinct lyrics version for a track, best first
/// (at most 8). `Err` = the providers could not be reached. Picking one is a
/// `get_lyrics` with it as a pinned `remembered`.
#[tauri::command]
pub async fn get_lyrics_versions(
    track_name: String,
    artist_name: String,
    album_name: String,
    duration_ms: u64,
    explicit: bool,
) -> Result<Vec<lyrics::VersionInfo>, String> {
    let q = lyrics::Query {
        track: &track_name,
        artist: &artist_name,
        album: &album_name,
        duration_ms,
        explicit,
    };
    lyrics::versions(&q).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(name: &str, kind: &str, active: bool, restricted: bool) -> spotify::Device {
        spotify::Device {
            id: Some(format!("id-{name}")),
            name: name.into(),
            device_type: kind.into(),
            is_active: active,
            volume_percent: Some(50),
            is_restricted: restricted,
            supports_volume: true,
            is_this_computer: false,
        }
    }

    #[test]
    fn an_active_usable_device_is_kept_even_when_a_computer_exists() {
        let devices = [
            device("Desk", "Computer", false, false),
            device("Phone", "Smartphone", true, false),
        ];
        assert!(matches!(pick_device(&devices), Target::Active(d) if d.name == "Phone"));
    }

    #[test]
    fn nothing_active_transfers_to_the_computer_first() {
        let devices = [
            device("Phone", "Smartphone", false, false),
            device("Desk", "computer", false, false),
        ];
        assert!(matches!(pick_device(&devices), Target::Transfer(d) if d.name == "Desk"));
        let phone_only = [device("Phone", "Smartphone", false, false)];
        assert!(matches!(pick_device(&phone_only), Target::Transfer(d) if d.name == "Phone"));
    }

    #[test]
    fn this_computer_comes_before_any_other_computer() {
        let mut here = device("Desk", "Computer", false, false);
        here.is_this_computer = true;
        let devices = [
            device("Laptop", "Computer", false, false),
            device("Phone", "Smartphone", false, false),
            here.clone(),
        ];
        assert!(matches!(pick_device(&devices), Target::Transfer(d) if d.name == "Desk"));

        // ...but never over a usable device that is already playing, and
        // never when it can't be transferred to or controlled.
        let mut active = devices.clone();
        active[0].is_active = true;
        assert!(matches!(pick_device(&active), Target::Active(d) if d.name == "Laptop"));
        let mut no_id = here.clone();
        no_id.id = None;
        let mut restricted = here;
        restricted.is_restricted = true;
        for unusable in [no_id, restricted] {
            let devices = [device("Laptop", "Computer", false, false), unusable];
            assert!(matches!(pick_device(&devices), Target::Transfer(d) if d.name == "Laptop"));
        }
    }

    #[test]
    fn a_web_player_is_kept_when_active_but_never_transferred_to() {
        let web = device("Web Player (Microsoft Edge)", "Computer", false, false);
        // With nothing else, nothing usable: the desktop app gets launched.
        assert!(matches!(pick_device(std::slice::from_ref(&web)), Target::None));
        let devices = [web.clone(), device("Phone", "Smartphone", false, false)];
        assert!(matches!(pick_device(&devices), Target::Transfer(d) if d.name == "Phone"));
        // Playing in a browser is the user's choice: never stolen.
        let mut playing = web;
        playing.is_active = true;
        assert!(matches!(pick_device(&[playing]), Target::Active(_)));
    }

    #[test]
    fn restricted_and_idless_devices_never_count() {
        let restricted_active = [
            device("TV", "TV", true, true),
            device("Desk", "Computer", false, false),
        ];
        assert!(matches!(pick_device(&restricted_active), Target::Transfer(d) if d.name == "Desk"));

        let only_restricted = [device("TV", "TV", true, true), device("Car", "Automobile", false, true)];
        assert!(matches!(pick_device(&only_restricted), Target::None));

        let mut no_id = device("Desk", "Computer", false, false);
        no_id.id = None;
        assert!(matches!(pick_device(&[no_id.clone()]), Target::None));
        // ...unless it is already active: nothing needs transferring then.
        no_id.is_active = true;
        assert!(matches!(pick_device(&[no_id]), Target::Active(_)));

        assert!(matches!(pick_device(&[]), Target::None));
    }

    #[test]
    fn only_strata_s_own_client_is_offered_for_sign_in_after_a_timeout() {
        use platform::Launch;
        let spawned = timed_out(Launch::Spawned);
        assert!(spawned.needs_login && spawned.launched && !spawned.ready);
        let still = timed_out(Launch::StillRunning);
        assert!(still.needs_login && !still.launched);
        // The user's own Spotify can't be shown by Strata, and the protocol
        // handler means no install was found.
        let user = timed_out(Launch::UserRunning);
        assert!(!user.needs_login && !user.launched);
        let protocol = timed_out(Launch::Protocol);
        assert!(!protocol.needs_login && !protocol.launched);
        assert!(protocol.message.contains("Couldn't find"));
    }

    #[test]
    fn progress_serializes_the_frontend_contract() {
        let json = |p: ConnectProgress| serde_json::to_value(p).unwrap();
        assert_eq!(json(ConnectProgress::Checking), serde_json::json!({ "stage": "checking" }));
        assert_eq!(
            json(ConnectProgress::Launching {
                launch: platform::Launch::StillRunning,
                this_computer: Some("DESK".into()),
            }),
            serde_json::json!({
                "stage": "launching",
                "launch": "still_running",
                "this_computer": "DESK"
            })
        );
        assert_eq!(
            json(ConnectProgress::Launching {
                launch: platform::Launch::Spawned,
                this_computer: None,
            }),
            serde_json::json!({
                "stage": "launching",
                "launch": "spawned",
                "this_computer": null
            })
        );
        assert_eq!(
            json(ConnectProgress::Waiting { elapsed_ms: 4500 }),
            serde_json::json!({ "stage": "waiting", "elapsed_ms": 4500 })
        );
        assert_eq!(
            json(ConnectProgress::Activating {
                device: "Desk".into()
            }),
            serde_json::json!({ "stage": "activating", "device": "Desk" })
        );
    }

    #[test]
    fn ready_serializes_every_contract_field() {
        let v = serde_json::to_value(timed_out(platform::Launch::Protocol)).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "device_id",
                "device_name",
                "launched",
                "message",
                "needs_login",
                "premium_required",
                "ready"
            ]
        );
    }

    #[test]
    fn login_failures_are_classified_for_the_connection_page() {
        use crate::error::Error;
        let kind = |e: Error| login_error(&e).kind;
        assert_eq!(kind(Error::Cancelled), "cancelled");
        assert_eq!(kind(Error::AuthDenied("access_denied".into())), "denied");
        assert_eq!(kind(Error::AuthDenied("server_error".into())), "other");
        // What a development-mode app answers for an account not on its list.
        assert_eq!(
            kind(Error::Status(
                403,
                "Check settings on developer.spotify.com/dashboard, the user may not be registered."
                    .into()
            )),
            "not_allowed"
        );
        assert_eq!(kind(Error::Status(500, String::new())), "other");
        assert_eq!(
            kind(Error::OAuth {
                status: 400,
                error: "invalid_client".into(),
                description: Some("Invalid client".into()),
            }),
            "invalid_client"
        );
        assert_eq!(kind(Error::PortInUse(8888)), "port_busy");
        assert_eq!(kind(Error::Timeout), "timeout");
        assert_eq!(kind(Error::Browser("no browser".into())), "browser");
        // The raw text travels along for the "other" case.
        let e = login_error(&Error::PortInUse(8888));
        assert!(e.message.contains("8888"));
        assert_eq!(login_error(&Error::Cancelled).message, "login cancelled");
    }

    #[tokio::test]
    async fn a_network_failure_during_login_is_network() {
        let e = reqwest::Client::new()
            .get("not a url")
            .send()
            .await
            .unwrap_err();
        assert_eq!(login_error(&crate::error::Error::Http(e)).kind, "network");
    }

    #[test]
    fn premium_required_is_recognised_from_the_player_403() {
        use crate::error::Error;
        let body = r#"{"error":{"status":403,"message":"Player command failed: Premium required","reason":"PREMIUM_REQUIRED"}}"#;
        assert!(is_premium_required(&Error::Status(403, body.into())));
        assert!(!is_premium_required(&Error::Status(403, "Forbidden".into())));
        assert!(!is_premium_required(&Error::Status(404, body.into())));
    }

    #[test]
    fn only_the_allowlisted_pages_can_be_opened() {
        let link = |s: &str| serde_json::from_value::<Link>(serde_json::json!(s));
        assert_eq!(link("dashboard").unwrap(), Link::Dashboard);
        assert_eq!(link("download").unwrap(), Link::Download);
        assert_eq!(link("premium").unwrap(), Link::Premium);
        assert!(link("https://example.com").is_err());
        assert!(link("Dashboard").is_err());
        assert!(link("").is_err());
        for l in [Link::Dashboard, Link::Download, Link::Premium] {
            let host = url::Url::parse(l.url()).unwrap().host_str().unwrap().to_string();
            assert!(
                host == "developer.spotify.com" || host == "www.spotify.com",
                "{host}"
            );
            assert!(l.url().starts_with("https://"));
        }
    }

    #[test]
    fn login_error_serializes_kind_and_message() {
        let v = serde_json::to_value(login_error(&crate::error::Error::Timeout)).unwrap();
        assert_eq!(
            v,
            serde_json::json!({ "kind": "timeout", "message": "timed out waiting for Spotify authorization" })
        );
    }
}
