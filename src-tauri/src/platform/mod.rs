use crate::error::Error;

/// Only `Spawned` is a client Strata started: it is killed, not shut down,
/// when Strata exits (which is why it never saves its volume).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Launch {
    Spawned,
    StillRunning,
    UserRunning,
    Protocol,
}

pub trait PlatformAdapter: Send + Sync {
    fn launch_spotify(&self) -> Result<Launch, Error>;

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

#[cfg(windows)]
pub fn on_app_exit() {
    windows::on_app_exit();
}

#[cfg(not(windows))]
pub fn on_app_exit() {}

#[cfg(windows)]
pub fn watch_media_session(on_change: impl Fn() + Send + Sync + 'static) {
    windows::media_session::watch(on_change);
}

#[cfg(windows)]
pub fn managed_debug_port() -> Option<u16> {
    windows::managed_debug_port()
}

#[cfg(not(windows))]
pub fn managed_debug_port() -> Option<u16> {
    None
}

#[cfg(windows)]
pub fn managed_main_window() -> Option<isize> {
    windows::managed_main_window()
}

#[cfg(not(windows))]
pub fn managed_main_window() -> Option<isize> {
    None
}

#[cfg(windows)]
pub fn login_handoff() -> bool {
    windows::login_handoff()
}

#[cfg(windows)]
pub fn user_shown() -> bool {
    windows::user_shown()
}

#[cfg(windows)]
pub fn own_link_recent() -> bool {
    windows::own_link_recent()
}

#[cfg(windows)]
pub fn show_spotify_for_login() {
    windows::show_spotify_for_login();
}

#[cfg(not(windows))]
pub fn show_spotify_for_login() {}

#[cfg(windows)]
pub fn resume_managed_hiding() {
    windows::resume_managed_hiding();
}

#[cfg(not(windows))]
pub fn resume_managed_hiding() {}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
pub struct SpotifyWindow {
    pub running: bool,
    pub managed: bool,
    pub shown: bool,
}

#[cfg(windows)]
pub fn spotify_window() -> SpotifyWindow {
    windows::spotify_window()
}

#[cfg(not(windows))]
pub fn spotify_window() -> SpotifyWindow {
    SpotifyWindow::default()
}

#[cfg(windows)]
pub fn show_spotify() -> Result<SpotifyWindow, Error> {
    windows::show_spotify()
}

#[cfg(not(windows))]
pub fn show_spotify() -> Result<SpotifyWindow, Error> {
    Ok(SpotifyWindow::default())
}

#[cfg(windows)]
pub fn hide_spotify() -> SpotifyWindow {
    windows::hide_spotify()
}

#[cfg(not(windows))]
pub fn hide_spotify() -> SpotifyWindow {
    SpotifyWindow::default()
}
