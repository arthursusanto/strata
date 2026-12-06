pub(crate) mod media_session;
mod process;

use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

use super::{Launch, PlatformAdapter, SpotifyWindow};
use crate::error::Error;

pub(crate) use process::{
    hide_spotify, login_handoff, managed_debug_port, managed_main_window, on_app_exit,
    own_link_recent, resume_managed_hiding, show_spotify_for_login, spotify_window, user_shown,
};

pub struct WindowsPlatform;

/// With no window to bring up (it was closed to the tray), a bare `spotify:`
/// deep link makes the running client show its own window. Only when one is
/// running, so this never starts Spotify.
pub(crate) fn show_spotify() -> Result<SpotifyWindow, Error> {
    if !process::raise_spotify() && process::spotify_already_running() {
        WindowsPlatform.open_uri("spotify:")?;
    }
    Ok(spotify_window())
}

fn find_spotify_exe() -> Option<PathBuf> {
    let candidates = [
        std::env::var("APPDATA")
            .ok()
            .map(|p| PathBuf::from(p).join("Spotify").join("Spotify.exe")),
        std::env::var("LOCALAPPDATA").ok().map(|p| {
            PathBuf::from(p)
                .join("Microsoft")
                .join("WindowsApps")
                .join("Spotify.exe")
        }),
    ];
    candidates.into_iter().flatten().find(|p| p.exists())
}

impl PlatformAdapter for WindowsPlatform {
    fn launch_spotify(&self) -> Result<Launch, Error> {
        // Never hide or kill the user's, and don't spawn a second instance
        // (that would *show* their window via Spotify's single-instance
        // signal).
        if process::spotify_already_running() {
            return Ok(if process::managed_running() {
                Launch::StillRunning
            } else {
                Launch::UserRunning
            });
        }
        match find_spotify_exe() {
            Some(exe) => process::launch_hidden_managed(&exe).map(|()| Launch::Spawned),
            None => self.open_uri("spotify:").map(|()| Launch::Protocol),
        }
    }

    fn open_uri(&self, uri: &str) -> Result<(), Error> {
        // `explorer <uri>` routes the URI through the registered protocol
        // handler. It may exit non-zero even on success, so we don't wait on it.
        process::note_own_link();
        Command::new("explorer").arg(uri).spawn()?;
        // Deep links make the running client re-show its window; if that
        // client is our hidden one, tuck it away again.
        process::nudge_rehide(Duration::from_secs(4));
        Ok(())
    }
}
