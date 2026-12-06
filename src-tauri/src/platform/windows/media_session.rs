//! The Web API is only polled, so a pause or skip made outside Strata (a
//! media key, a headset button, Spotify's own window) shows up to 5 s late.
//! The desktop client reports to the system media controls at once.

use std::sync::{Arc, Mutex};

use windows::core::{Ref, Result, RuntimeType};
use windows::Foundation::TypedEventHandler;
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
};

struct Watch {
    on_change: Box<dyn Fn() + Send + Sync>,
    sessions: Mutex<Vec<(Session, i64, i64)>>,
    seen: Mutex<String>,
}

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
