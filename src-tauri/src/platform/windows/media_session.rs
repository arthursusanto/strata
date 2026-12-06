//! Spotify's play state as Windows hears it.
//!
//! The Web API is only polled (sync), so a pause or skip made outside Strata
//! (a media key, a headset button, Spotify's own window) showed up to 5 s
//! late, the lyrics running on meanwhile. The desktop client reports to the
//! system media controls at once: a new play status or track title there
//! wakes the poll.

use std::sync::{Arc, Mutex};

use windows::core::{Ref, Result, RuntimeType};
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
};

struct Watch {
    on_change: Box<dyn Fn() + Send + Sync>,
    /// Spotify's sessions being listened to, with their two registrations.
    sessions: Mutex<Vec<(Session, i64, i64)>>,
    /// The status and title last reported.
    seen: Mutex<String>,
}

/// Call `on_change` whenever a Spotify on this machine reports a new play
/// status or track. For the life of the app.
pub(crate) fn watch(on_change: impl Fn() + Send + Sync + 'static) {
    let watch = Arc::new(Watch {
        on_change: Box::new(on_change),
        sessions: Mutex::new(Vec::new()),
        seen: Mutex::new(String::new()),
    });
    // Off the main thread: the request blocks, and must not run in its STA.
    std::thread::spawn(move || {
        if let Err(e) = start(watch) {
            eprintln!("[strata] system media controls unavailable: {e}");
        }
    });
}

fn start(watch: Arc<Watch>) -> Result<()> {
    let manager = Manager::RequestAsync()?.get()?;
    let w = watch.clone();
    manager.SessionsChanged(&TypedEventHandler::new(move |manager: Ref<Manager>, _| {
        if let Some(manager) = manager.as_ref() {
            w.listen(manager);
        }
        Ok(())
    }))?;
    watch.listen(&manager);
    // The registrations go with the manager: kept for good.
    std::mem::forget(manager);
    Ok(())
}

impl Watch {
    /// Listen to the Spotify sessions there are now (they come and go with
    /// the client).
    fn listen(self: &Arc<Self>, manager: &Manager) {
        let mut held = self.sessions.lock().unwrap();
        for (session, info, media) in held.drain(..) {
            let _ = session.RemovePlaybackInfoChanged(info);
            let _ = session.RemoveMediaPropertiesChanged(media);
        }
        let Ok(sessions) = manager.GetSessions() else {
            return;
        };
        for session in sessions {
            // "Spotify.exe", or the Store app's "SpotifyAB.SpotifyMusic_…".
            let spotify = session
                .SourceAppUserModelId()
                .is_ok_and(|id| id.to_string_lossy().to_ascii_lowercase().contains("spotify"));
            if !spotify {
                continue;
            }
            let info = session.PlaybackInfoChanged(&self.on_event());
            let media = session.MediaPropertiesChanged(&self.on_event());
            if let (Ok(info), Ok(media)) = (info, media) {
                held.push((session, info, media));
            }
        }
    }

    fn on_event<A: RuntimeType + 'static>(self: &Arc<Self>) -> TypedEventHandler<Session, A> {
        let w = self.clone();
        TypedEventHandler::new(move |session: Ref<Session>, _| {
            if let Some(session) = session.as_ref() {
                w.check(session);
            }
            Ok(())
        })
    }

    /// Spotify raises these events more often than anything changes (several
    /// per track, as the title and then the artwork arrive): only a new
    /// status or title counts.
    fn check(&self, session: &Session) {
        let status = session
            .GetPlaybackInfo()
            .and_then(|info| info.PlaybackStatus())
            .map_or(-1, |status| status.0);
        let title = session
            .TryGetMediaPropertiesAsync()
            .and_then(|op| op.get())
            .and_then(|media| media.Title())
            .map(|title| title.to_string_lossy())
            .unwrap_or_default();
        let now = format!("{status}|{title}");
        let mut seen = self.seen.lock().unwrap();
        if *seen != now {
            *seen = now;
            drop(seen);
            (self.on_change)();
        }
    }
}
