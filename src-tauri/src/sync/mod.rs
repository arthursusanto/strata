//! The Web API has no push channel for playback state, so we poll `GET
//! /me/player`.

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::Notify;

use crate::error::Error;
use crate::spotify::{self, PlaybackState};

pub const PLAYBACK_EVENT: &str = "playback://state";

const POLL_PLAYING: Duration = Duration::from_millis(1000);
const POLL_IDLE: Duration = Duration::from_millis(3000);
const POLL_LOGGED_OUT: Duration = Duration::from_millis(5000);
/// Spotify's rate budget is a rolling ~30s window, REDUCED for
/// development-mode apps: sustained 1req/s plus the auxiliary pollers sits
/// near that edge and long sessions eventually trip 429s.
const POLL_STEADY_MAX: Duration = Duration::from_millis(5000);
/// Let Spotify's backend settle after an action before re-reading state.
const SETTLE_AFTER_NUDGE: Duration = Duration::from_millis(200);
/// The first read after a nudge can still show the state from before the
/// action (a read 0.3 s after a start does). Otherwise a paused player is
/// next read 3 s later, after the frontend's optimistic state has lapsed,
/// and a seek of under PROGRESS_JUMP_MS is never emitted at all.
const POLLS_AFTER_NUDGE: u8 = 3;
const ERROR_GRACE: Duration = Duration::from_secs(30);
/// Unchanged-state emits are suppressed, but a heartbeat this often keeps the
/// frontend's interpolation anchor fresh (its glide clock absorbs the drift).
const HEARTBEAT: Duration = Duration::from_secs(5);
const PROGRESS_JUMP_MS: i64 = 1500;

pub struct SyncState(pub Arc<Notify>);

impl SyncState {
    pub fn nudge(&self) {
        self.0.notify_one();
    }
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
enum Session {
    Ok,
    Unreachable,
    Revoked,
}

fn session_of(e: &Error) -> Session {
    match e {
        Error::NotLoggedIn | Error::AuthDenied(_) | Error::OAuth { .. } => Session::Revoked,
        _ => Session::Unreachable,
    }
}

#[derive(Serialize, Clone, Debug)]
struct PlaybackEvent {
    state: Option<PlaybackState>,
    authorized: bool,
    session: Session,
    estimated: bool,
    staleness_ms: Option<u64>,
}

impl PlaybackEvent {
    fn empty(session: Session) -> Self {
        Self {
            state: None,
            authorized: session == Session::Ok,
            session,
            estimated: false,
            staleness_ms: None,
        }
    }
}

/// `progress_ms` and `staleness_ms` vary every poll by nature and must not
/// defeat emit suppression.
fn comparable(ev: &PlaybackEvent) -> serde_json::Value {
    let mut v = serde_json::to_value(ev).unwrap_or(serde_json::Value::Null);
    if let Some(state) = v.get_mut("state").and_then(|s| s.as_object_mut()) {
        state.insert("progress_ms".into(), 0.into());
    }
    if let Some(top) = v.as_object_mut() {
        top.insert("staleness_ms".into(), 0.into());
    }
    v
}

/// Re-emitting the raw snapshot would rewind the frontend, which anchors
/// every event at arrival.
fn projected(s: &PlaybackState, age: Duration) -> PlaybackState {
    let mut s = s.clone();
    if s.is_playing {
        let advanced = s.progress_ms.saturating_add(age.as_millis() as u64);
        s.progress_ms = match &s.item {
            Some(t) if t.duration_ms > 0 => advanced.min(t.duration_ms),
            _ => advanced,
        };
    }
    s
}

fn progress_jump(progress: u64, emitted: u64, emitted_playing: bool, since_emit: Duration) -> bool {
    let elapsed = if emitted_playing {
        since_emit.as_millis() as i64
    } else {
        0
    };
    (progress as i64 - (emitted as i64 + elapsed)).abs() > PROGRESS_JUMP_MS
}

/// The rate-limit cooldown must run out untouched: a nudge is remembered but
/// polling earlier only prolongs the limit.
fn sleep_plan(cadence: Duration, cooldown: Option<Duration>) -> (Duration, Duration) {
    let hard = cooldown.unwrap_or(Duration::ZERO);
    (hard, cadence.saturating_sub(hard))
}

async fn wait_cooldown(remaining: Duration, notify: &Notify) -> bool {
    if remaining.is_zero() {
        return false;
    }
    let deadline = tokio::time::sleep(remaining);
    tokio::pin!(deadline);
    let mut nudged = false;
    loop {
        tokio::select! {
            biased;
            _ = &mut deadline => return nudged,
            _ = notify.notified() => nudged = true,
        }
    }
}

async fn wait_or_nudge(cadence: Duration, notify: &Notify) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(cadence) => false,
        _ = notify.notified() => true,
    }
}

struct Tracker {
    last_good: Option<(PlaybackState, Instant)>,
    err_streak: u32,
    none_streak: u32,
    stable_streak: u32,
    last_uri: Option<String>,
    last_playing: bool,
    last_cadence_logged: Duration,
}

impl Tracker {
    fn new() -> Self {
        Self {
            last_good: None,
            err_streak: 0,
            none_streak: 0,
            stable_streak: 0,
            last_uri: None,
            last_playing: false,
            last_cadence_logged: Duration::ZERO,
        }
    }

    fn decide(
        &mut self,
        result: Result<Option<PlaybackState>, Error>,
        now: Instant,
        staleness_ms: u64,
    ) -> (PlaybackEvent, Duration) {
        // While playback moves between devices Spotify can report a session
        // with no item for a poll: that poll gets the empty poll's flicker
        // guard below. (The DJ between songs has no item either, but keeps
        // its context.)
        let moving = |s: &PlaybackState| {
            s.item.is_none()
                && s.context.as_ref().is_none_or(|c| c.uri != crate::commands::DJ_URI)
                && self.none_streak == 0
                && self.last_good.as_ref().is_some_and(|(good, _)| good.item.is_some())
        };
        let result = result.map(|state| state.filter(|s| !moving(s)));
        match result {
            Ok(Some(state)) => {
                self.err_streak = 0;
                self.none_streak = 0;

                let uri = state.item.as_ref().map(|t| t.uri.clone());
                let same = uri == self.last_uri && state.is_playing == self.last_playing;
                self.stable_streak = if state.is_playing && same {
                    self.stable_streak.saturating_add(1)
                } else {
                    0
                };
                self.last_uri = uri;
                self.last_playing = state.is_playing;

                let mut cadence = if !state.is_playing {
                    POLL_IDLE
                } else if self.stable_streak >= 24 {
                    POLL_STEADY_MAX
                } else if self.stable_streak >= 12 {
                    Duration::from_millis(3000)
                } else if self.stable_streak >= 6 {
                    Duration::from_millis(2000)
                } else {
                    POLL_PLAYING
                };
                if cadence != self.last_cadence_logged {
                    eprintln!(
                        "[sync] poll cadence {}ms (streak {})",
                        cadence.as_millis(),
                        self.stable_streak
                    );
                    self.last_cadence_logged = cadence;
                }
                if state.is_playing {
                    if let Some(item) = &state.item {
                        let remaining = item.duration_ms.saturating_sub(state.progress_ms) + 300;
                        cadence = cadence.min(Duration::from_millis(remaining.max(500)));
                    }
                }

                self.last_good = Some((state.clone(), now));
                (
                    PlaybackEvent {
                        state: Some(state),
                        authorized: true,
                        session: Session::Ok,
                        estimated: false,
                        staleness_ms: Some(staleness_ms),
                    },
                    cadence,
                )
            }
            Ok(None) => {
                self.err_streak = 0;
                self.none_streak += 1;
                self.stable_streak = 0;
                // Spotify briefly reports no playback around track/device
                // transitions. Require two consecutive empties (or a stale
                // last-good) before telling the UI nothing is playing.
                match &self.last_good {
                    Some((s, at))
                        if self.none_streak < 2
                            && now.duration_since(*at) < Duration::from_secs(10) =>
                    {
                        (coast(s, *at, now), POLL_PLAYING)
                    }
                    _ => {
                        self.last_good = None;
                        (PlaybackEvent::empty(Session::Ok), POLL_IDLE)
                    }
                }
            }
            Err(e) => {
                self.err_streak += 1;
                self.stable_streak = 0;
                if session_of(&e) == Session::Revoked {
                    self.last_good = None;
                    return (PlaybackEvent::empty(Session::Revoked), POLL_LOGGED_OUT);
                }
                // Capped so the 30s ERROR_GRACE window actually fits several
                // retries before the UI drops to "unreachable".
                let backoff = POLL_PLAYING * 2u32.pow(self.err_streak.min(3));
                let wait = match &e {
                    Error::RateLimited(secs) => {
                        eprintln!("[sync] rate limited (429), retry-after {secs}s");
                        Duration::from_secs(*secs)
                    }
                    _ => Duration::ZERO,
                };
                match &self.last_good {
                    Some((s, at)) if now.duration_since(*at) + wait < ERROR_GRACE => {
                        (coast(s, *at, now), backoff)
                    }
                    _ => (
                        PlaybackEvent::empty(Session::Unreachable),
                        backoff.max(POLL_LOGGED_OUT),
                    ),
                }
            }
        }
    }
}

fn coast(s: &PlaybackState, at: Instant, now: Instant) -> PlaybackEvent {
    PlaybackEvent {
        state: Some(projected(s, now.duration_since(at))),
        authorized: true,
        session: Session::Ok,
        estimated: true,
        staleness_ms: None,
    }
}

/// Loopback hears whatever this PC outputs: with Spotify on a phone, a
/// speaker or a TV it would only hear unrelated audio. Any computer counts,
/// not just this machine's client by name: the web player here is a computer
/// under another name.
fn plays_here(state: Option<&PlaybackState>) -> bool {
    state.is_some_and(|s| {
        s.is_playing
            && s.device.as_ref().is_some_and(|d| d.device_type.eq_ignore_ascii_case("computer"))
    })
}

pub fn start(app: AppHandle, notify: Arc<Notify>) {
    tauri::async_runtime::spawn(async move {
        let mut tracker = Tracker::new();
        let mut last_cmp: Option<serde_json::Value> = None;
        let mut last_emit: Option<Instant> = None;
        let mut last_emit_progress: u64 = 0;
        let mut last_emit_playing = false;
        let mut after_nudge = 0u8;

        loop {
            let poll_started = Instant::now();
            let result = spotify::get_playback().await;
            let now = Instant::now();
            // progress_ms was measured server-side roughly mid-request.
            let staleness = (now.duration_since(poll_started).as_millis() / 2) as u64;
            let (event, cadence) = tracker.decide(result, now, staleness);
            let settling = after_nudge > 0;
            after_nudge = after_nudge.saturating_sub(1);
            let cadence = if settling { cadence.min(POLL_PLAYING) } else { cadence };

            // A window on a second monitor remains active even without keyboard
            // focus; only a hidden/minimized window should release the capture.
            let visible = app.get_webview_window("main").is_some_and(|window| {
                window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
            });
            crate::audio::set_capturing(&app, visible && plays_here(event.state.as_ref()));

            let cmp = comparable(&event);
            let jump = match (&event.state, last_emit) {
                (Some(s), Some(at)) => progress_jump(
                    s.progress_ms,
                    last_emit_progress,
                    last_emit_playing,
                    now.duration_since(at),
                ),
                _ => false,
            };
            let heartbeat_due = last_emit.is_none_or(|at| now.duration_since(at) >= HEARTBEAT);
            if last_cmp.as_ref() != Some(&cmp) || jump || heartbeat_due || settling {
                let _ = app.emit(PLAYBACK_EVENT, &event);
                last_cmp = Some(cmp);
                last_emit = Some(now);
                last_emit_progress = event.state.as_ref().map_or(0, |s| s.progress_ms);
                last_emit_playing = event.state.as_ref().is_some_and(|s| s.is_playing);
            }

            let (hard, soft) = sleep_plan(cadence, spotify::rate_limit_remaining());
            let nudged = wait_cooldown(hard, &notify).await || wait_or_nudge(soft, &notify).await;
            if nudged {
                tracker.stable_streak = 0;
                after_nudge = POLLS_AFTER_NUDGE;
                tokio::time::sleep(SETTLE_AFTER_NUDGE).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::spotify::Track;

    fn playing(progress_ms: u64, duration_ms: u64) -> PlaybackState {
        PlaybackState {
            is_playing: true,
            progress_ms,
            shuffle_state: false,
            repeat_state: "off".into(),
            device: None,
            item: Some(Track {
                id: Some("t1".into()),
                uri: "spotify:track:t1".into(),
                name: "Song".into(),
                artists: vec![],
                album: None,
                duration_ms,
                explicit: false,
            }),
            context: None,
            disallows: None,
        }
    }

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    fn primed(state: PlaybackState, t0: Instant) -> Tracker {
        let mut t = Tracker::new();
        let (ev, _) = t.decide(Ok(Some(state)), t0, 20);
        assert_eq!(ev.session, Session::Ok);
        assert!(ev.authorized && !ev.estimated);
        t
    }

    #[test]
    fn transient_failure_coasts_then_becomes_unreachable() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);

        let (ev, cadence) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(2), 0);
        assert_eq!(ev.session, Session::Ok);
        assert!(ev.authorized && ev.estimated);
        assert_eq!(ev.state.as_ref().unwrap().progress_ms, 12_000);
        assert_eq!(cadence, secs(2));

        let (ev, cadence) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(31), 0);
        assert_eq!(ev.session, Session::Unreachable);
        assert!(!ev.authorized && ev.state.is_none());
        assert_eq!(cadence, POLL_LOGGED_OUT);
    }

    #[test]
    fn revoked_skips_the_grace_window() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);

        let (ev, cadence) = t.decide(Err(Error::NotLoggedIn), t0 + secs(1), 0);
        assert_eq!(ev.session, Session::Revoked);
        assert!(!ev.authorized && ev.state.is_none() && !ev.estimated);
        assert_eq!(cadence, POLL_LOGGED_OUT);
        let (ev, _) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(2), 0);
        assert_eq!(ev.session, Session::Unreachable);
    }

    #[test]
    fn rate_limit_outlasting_the_grace_window_is_unreachable_at_once() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);
        let (ev, _) = t.decide(Err(Error::RateLimited(3)), t0 + secs(1), 0);
        assert_eq!(ev.session, Session::Ok);
        let (ev, _) = t.decide(Err(Error::RateLimited(60)), t0 + secs(2), 0);
        assert_eq!(ev.session, Session::Unreachable);
    }

    #[test]
    fn coasting_projects_a_playing_snapshot_forward_and_clamps() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);
        let (ev, _) = t.decide(Ok(None), t0 + secs(3), 0);
        assert!(ev.estimated);
        assert_eq!(ev.state.as_ref().unwrap().progress_ms, 13_000);

        let mut t = primed(playing(199_000, 200_000), t0);
        let (ev, _) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(5), 0);
        assert_eq!(ev.state.as_ref().unwrap().progress_ms, 200_000);
    }

    #[test]
    fn one_itemless_poll_between_devices_is_coasted_through() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);
        let mut itemless = playing(0, 0);
        itemless.item = None;
        let (ev, _) = t.decide(Ok(Some(itemless.clone())), t0 + secs(1), 0);
        assert!(ev.estimated && ev.state.as_ref().unwrap().item.is_some());
        let (ev, _) = t.decide(Ok(Some(itemless.clone())), t0 + secs(2), 0);
        assert!(!ev.estimated && ev.state.as_ref().unwrap().item.is_none());
        let (ev, _) = t.decide(Ok(Some(itemless.clone())), t0 + secs(3), 0);
        assert!(!ev.estimated && ev.state.as_ref().unwrap().item.is_none());

        let mut t = primed(playing(10_000, 200_000), t0);
        itemless.context = Some(crate::spotify::Context {
            uri: crate::commands::DJ_URI.into(),
            context_type: None,
        });
        let (ev, _) = t.decide(Ok(Some(itemless)), t0 + secs(1), 0);
        assert!(!ev.estimated && ev.state.as_ref().unwrap().item.is_none());
    }

    #[test]
    fn coasting_leaves_a_paused_snapshot_alone() {
        let t0 = Instant::now();
        let mut paused = playing(10_000, 200_000);
        paused.is_playing = false;
        let mut t = primed(paused, t0);
        let (ev, _) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(8), 0);
        assert!(ev.estimated);
        assert_eq!(ev.state.as_ref().unwrap().progress_ms, 10_000);
    }

    #[test]
    fn projected_coast_is_not_a_progress_jump() {
        let t0 = Instant::now();
        let mut t = primed(playing(10_000, 200_000), t0);
        let (ev, _) = t.decide(Err(Error::Other("timeout".into())), t0 + secs(8), 0);
        let progress = ev.state.as_ref().unwrap().progress_ms;
        assert!(!progress_jump(progress, 10_000, true, secs(8)));
        assert!(progress_jump(10_000, 10_000, true, secs(8)));
        assert!(!progress_jump(10_000, 10_000, false, secs(8)));
        assert!(progress_jump(30_000, 10_000, false, secs(8)));
    }

    #[test]
    fn disallows_change_defeats_emit_suppression() {
        let mut a = playing(10_000, 200_000);
        let mut b = a.clone();
        b.progress_ms = 15_000;
        let ev = |s: &PlaybackState| PlaybackEvent {
            state: Some(s.clone()),
            authorized: true,
            session: Session::Ok,
            estimated: false,
            staleness_ms: Some(20),
        };
        assert_eq!(comparable(&ev(&a)), comparable(&ev(&b)));
        a.disallows = Some([("pausing".to_string(), true)].into_iter().collect());
        assert_ne!(comparable(&ev(&a)), comparable(&ev(&b)));
    }

    #[test]
    fn event_serializes_the_frontend_contract() {
        let json = serde_json::to_value(PlaybackEvent::empty(Session::Revoked)).unwrap();
        assert_eq!(json["session"], "revoked");
        assert_eq!(json["authorized"], false);
        assert_eq!(json["estimated"], false);
        assert_eq!(json["state"], serde_json::Value::Null);
        let json = serde_json::to_value(PlaybackEvent::empty(Session::Unreachable)).unwrap();
        assert_eq!(json["session"], "unreachable");
        let json = serde_json::to_value(PlaybackEvent::empty(Session::Ok)).unwrap();
        assert_eq!(json["session"], "ok");
        assert_eq!(json["authorized"], true);
    }

    #[tokio::test(start_paused = true)]
    async fn nudge_during_cooldown_is_remembered_not_obeyed() {
        let notify = Arc::new(Notify::new());
        let n = notify.clone();
        tokio::spawn(async move {
            tokio::time::sleep(secs(1)).await;
            n.notify_one();
        });
        let started = tokio::time::Instant::now();
        assert!(wait_cooldown(secs(3), &notify).await);
        assert!(started.elapsed() >= secs(3));
        assert!(!wait_or_nudge(secs(1), &notify).await);
    }
}
