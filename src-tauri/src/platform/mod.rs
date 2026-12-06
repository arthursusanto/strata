//! Platform abstraction — the *only* place OS-specific behavior lives.
//!
//! Everything else in the backend is portable (HTTP + keychain). When macOS or
//! Linux support lands, implement `PlatformAdapter` for that OS and add a `cfg`
//! branch to `adapter()`. No other module should learn what OS it's on.
//!
//! Phase 0 only needs `name()`. Launch/window/media-key methods are declared
//! now so the shape is fixed early; they're filled in Phase 2.

use crate::error::Error;

/// What `launch_spotify` found or did. Only `Spawned` is a client Strata
/// started: it is hidden and bound to Strata's lifetime, so it is killed, not
/// shut down, when Strata exits (which is why it never saves its volume).
/// Serialized into the connection progress the frontend shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Launch {
    /// Started the desktop app, hidden and managed.
    Spawned,
    /// Strata's own managed client from an earlier launch is still running.
    StillRunning,
    /// A Spotify Strata doesn't own (the user's) is running: left alone.
    UserRunning,
    /// No install at a known path: `spotify:` went to the OS protocol handler.
    Protocol,
}

#[allow(dead_code)]
pub trait PlatformAdapter: Send + Sync {
    /// Short lowercase platform name, e.g. "windows".
    fn name(&self) -> &'static str;

    /// Whether the official Spotify desktop app appears to be installed.
    fn is_spotify_installed(&self) -> bool;

    /// Launch the Spotify desktop app so it becomes a Connect target, and say
    /// what that took (a Spotify that is already running is left alone).
    fn launch_spotify(&self) -> Result<Launch, Error>;

    /// Hand a `spotify:` URI to the desktop app via the OS protocol handler.
    /// This is how we start the AI DJ (which has no Web API) and deep-link into
    /// contexts the running client should play.
    fn open_uri(&self, uri: &str) -> Result<(), Error>;
}

#[cfg(windows)]
mod windows;
#[cfg(not(windows))]
mod unsupported;

#[cfg(windows)]
pub fn adapter() -> Box<dyn PlatformAdapter> {
    Box::new(windows::WindowsPlatform)
}

#[cfg(not(windows))]
pub fn adapter() -> Box<dyn PlatformAdapter> {
    Box::new(unsupported::UnsupportedPlatform)
}

/// App-lifecycle hook, called once on `RunEvent::Exit`. Not a trait method:
/// it's Strata's own teardown (release the managed hidden Spotify), not a
/// capability the frontend drives.
#[cfg(windows)]
pub fn on_app_exit() {
    windows::on_app_exit();
}

#[cfg(not(windows))]
pub fn on_app_exit() {}

/// Call `on_change` whenever the Spotify on this machine reports a new play
/// status or track to the OS (a media key, Spotify's own window).
#[cfg(windows)]
pub fn watch_media_session(on_change: impl Fn() + Send + Sync + 'static) {
    windows::media_session::watch(on_change);
}

/// The loopback DevTools port of the Spotify client Strata launched, while it
/// runs; `None` for a client the user started (desktop_view.rs then isn't
/// available) and off Windows.
#[cfg(windows)]
pub fn managed_debug_port() -> Option<u16> {
    windows::managed_debug_port()
}

#[cfg(not(windows))]
pub fn managed_debug_port() -> Option<u16> {
    None
}

/// The main window (HWND as an integer) of the Spotify client Strata
/// launched, shown or hidden, while it is a top-level window.
#[cfg(windows)]
pub fn managed_main_window() -> Option<isize> {
    windows::managed_main_window()
}

#[cfg(not(windows))]
pub fn managed_main_window() -> Option<isize> {
    None
}

/// A login handoff is under way: Strata's own client is on screen as itself.
#[cfg(windows)]
pub fn login_handoff() -> bool {
    windows::login_handoff()
}

/// The user asked to see Strata's own client as itself (the "Spotify app"
/// toggle), until they hide it again.
#[cfg(windows)]
pub fn user_shown() -> bool {
    windows::user_shown()
}

/// Strata opened a `spotify:` link in the last few seconds.
#[cfg(windows)]
pub fn own_link_recent() -> bool {
    windows::own_link_recent()
}

/// Login handoff: a signed-out desktop client shows its login window, which
/// the managed launch hides like any other. Show what we hid and stop
/// re-hiding until `resume_managed_hiding`. Only Strata's own Spotify is
/// touched; there is nothing to do off Windows.
#[cfg(windows)]
pub fn show_spotify_for_login() {
    windows::show_spotify_for_login();
}

#[cfg(not(windows))]
pub fn show_spotify_for_login() {}

/// End a login handoff (a device registered): hide the managed client again.
/// A no-op unless a handoff is in progress.
#[cfg(windows)]
pub fn resume_managed_hiding() {
    windows::resume_managed_hiding();
}

#[cfg(not(windows))]
pub fn resume_managed_hiding() {}

/// The Spotify desktop client's window, as the "Spotify app" toggle shows it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct SpotifyWindow {
    /// A Spotify desktop client is running.
    pub running: bool,
    /// It is the one Strata launched (hidden and managed), so Strata may
    /// hide it again. A Spotify the user started is never hidden.
    pub managed: bool,
    /// Strata's own client has a window on screen (shown, not minimized).
    pub shown: bool,
}

/// The desktop client's state for the toggle.
#[cfg(windows)]
pub fn spotify_window() -> SpotifyWindow {
    windows::spotify_window()
}

#[cfg(not(windows))]
pub fn spotify_window() -> SpotifyWindow {
    SpotifyWindow::default()
}

/// Show the desktop client so the user can reach its own settings: Strata's
/// own is un-hidden, restored and brought to the front, and stays visible
/// until `hide_spotify`; a Spotify the user started is only brought forward.
#[cfg(windows)]
pub fn show_spotify() -> Result<SpotifyWindow, Error> {
    windows::show_spotify()
}

#[cfg(not(windows))]
pub fn show_spotify() -> Result<SpotifyWindow, Error> {
    Ok(SpotifyWindow::default())
}

/// Hide Strata's own client again. A Spotify the user started is left alone.
#[cfg(windows)]
pub fn hide_spotify() -> SpotifyWindow {
    windows::hide_spotify()
}

#[cfg(not(windows))]
pub fn hide_spotify() -> SpotifyWindow {
    SpotifyWindow::default()
}
