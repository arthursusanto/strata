//! Strata — a custom GUI layer over Spotify.
//!
//! Architecture: the app is a *controller*. It never touches audio; the
//! official Spotify desktop app does playback in the background. This crate
//! owns authentication (OAuth PKCE), the Spotify Web API client, a lyrics
//! provider, the sync engine that streams playback state to the UI, and a
//! platform-abstraction seam so Windows-only code stays isolated.

mod audio;
mod auth;
#[cfg(windows)]
mod cdp;
mod commands;
mod config;
#[cfg(windows)]
mod desktop_view;
mod error;
mod lyrics;
mod platform;
mod spotify;
mod spotify_view;
mod sync;

use std::sync::Arc;

use tauri::Manager;
use tokio::sync::Notify;

/// Service name used for all Strata entries in the OS keychain.
pub const KEYRING_SERVICE: &str = "com.strata.app";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Load a local .env (if present) so a dev can set STRATA_SPOTIFY_CLIENT_ID
    // without touching the OS keychain. Silent if the file is absent. Not in
    // a release build: that one would read whatever .env sits in the folder
    // it is started from.
    #[cfg(debug_assertions)]
    dotenvy::dotenv().ok();

    let mut builder = tauri::Builder::default();

    // Single instance: must be the first plugin so a second launch hands off
    // and exits before doing any work. The callback runs in the *first*
    // instance — surface its window instead of opening another app.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }));
        // Window geometry persistence: native apps implement this themselves;
        // Tauri only gets it via this plugin. Saves position/size/maximized on
        // close (to the app data dir) and restores on create.
        builder = builder.plugin(tauri_plugin_window_state::Builder::default().build());
    }

    builder
        .setup(|app| {
            // Start the playback sync loop and expose its nudge handle so
            // transport commands can trigger a fast re-poll.
            let notify = Arc::new(Notify::new());
            app.manage(sync::SyncState(notify.clone()));
            #[cfg(windows)]
            {
                let notify = notify.clone();
                platform::watch_media_session(move || notify.notify_one());
            }
            sync::start(app.handle().clone(), notify);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // setup / auth
            commands::get_setup_state,
            commands::set_client_id,
            commands::start_login,
            commands::cancel_login,
            commands::get_session,
            commands::logout,
            commands::get_platform,
            // playback (read)
            commands::get_playback,
            commands::get_devices,
            commands::get_queue,
            // playback (transport)
            commands::resume,
            commands::resume_confirmed,
            commands::pause,
            commands::next_track,
            commands::previous_track,
            commands::seek,
            commands::set_volume,
            commands::set_shuffle,
            commands::set_repeat,
            commands::transfer_playback,
            commands::add_to_queue,
            commands::play_context,
            commands::play_context_track,
            commands::play_track,
            // spotify process management
            commands::ensure_spotify_ready,
            commands::show_spotify_for_login,
            commands::open_link,
            commands::get_spotify_window,
            commands::show_spotify_window,
            commands::hide_spotify_window,
            commands::play_dj,
            // Spotify page view (embedded child webview)
            spotify_view::show_spotify_view,
            spotify_view::set_spotify_view_bounds,
            spotify_view::hide_spotify_view,
            spotify_view::preload_spotify_view,
            spotify_view::warm_spotify_view,
            spotify_view::release_spotify_view,
            // search / library
            commands::get_my_playlists,
            commands::get_playlist_tracks,
            commands::get_saved_tracks,
            commands::get_saved_albums,
            // lyrics
            commands::get_lyrics,
            commands::get_lyrics_versions,
        ])
        // Strata's own Spotify client window may be inside the main window
        // (desktop_view.rs): handed back before the main window goes, or it
        // would be destroyed with it.
        .on_window_event(|window, event| {
            #[cfg(windows)]
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                )
            {
                desktop_view::release_now();
            }
            let _ = (window, event);
        })
        .build(tauri::generate_context!())
        .expect("error while running Strata")
        .run(|_app, event| {
            // Tier-1 teardown of the managed hidden Spotify is the job-object
            // handle closing (the kernel does it even on a crash); this hook
            // makes it deterministic and covers the taskkill fallback tier.
            if let tauri::RunEvent::Exit = event {
                platform::on_app_exit();
            }
        });
}
