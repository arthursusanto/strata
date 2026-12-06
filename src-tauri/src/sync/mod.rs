//! The sync engine.
//!
//! The Web API has no push channel for playback state, so we poll `GET
//! /me/player` and emit each authoritative snapshot to the frontend as a
//! `playback://state` event. Two things keep this from feeling like a laggy
//! webpage:
//!
//!   1. **Adaptive cadence** — poll ~1s while playing, back off to ~3s when
//!      idle, and ~5s when logged out, to stay light on rate limits.
//!   2. **Nudge** — after any user action a command calls `nudge()`, which
//!      wakes the loop early (after a short settle) so the optimistic UI on the
//!      frontend reconciles against fresh truth almost immediately.
//!
//! The frontend owns the *feel* (local progress interpolation + optimistic
//! updates); this loop owns the *truth*.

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
/// Steady-state cap once a track is clearly playing through. Spotify's rate
/// budget is a rolling ~30s window, REDUCED for development-mode apps —
/// sustained 1req/s plus the auxiliary pollers sits near that edge and long
/// sessions eventually trip 429s. Confidence-decayed polling cuts the
/// steady-state by ~80% while nudges/track-changes restore 1s instantly.
const POLL_STEADY_MAX: Duration = Duration::from_millis(5000);
/// Let Spotify's backend settle after an action before re-reading state.
const SETTLE_AFTER_NUDGE: Duration = Duration::from_millis(200);
/// That first read can still show the state from before the action (a read
/// 0.3 s after a start does), so this many polls after a nudge run at the
/// fast cadence and are emitted whatever they show. Otherwise a paused
/// player is next read 3 s later, after the frontend's optimistic state has
/// lapsed, and a seek of under PROGRESS_JUMP_MS is never emitted at all.
const POLLS_AFTER_NUDGE: u8 = 3;
/// How long a transient failure may coast on the last good snapshot before we
/// admit we've lost the connection.
const ERROR_GRACE: Duration = Duration::from_secs(30);
/// Unchanged-state emits are suppressed, but a heartbeat this often keeps the
/// frontend's interpolation anchor fresh (its glide clock absorbs the drift).
const HEARTBEAT: Duration = Duration::from_secs(5);
/// Progress deviating this far from the interpolated expectation means an
/// external seek happened — emit immediately instead of waiting for the beat.
const PROGRESS_JUMP_MS: i64 = 1500;

/// Managed Tauri state: lets commands wake the poll loop early.
pub struct SyncState(pub Arc<Notify>);

impl SyncState {
    pub fn nudge(&self) {
        self.0.notify_one();
    }
}

/// What the last poll said about the session, as far as the UI cares.
#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
enum Session {
    /// Spotify answered with a valid token (or we are coasting on a recent
    /// answer through a transient failure).
    Ok,
    /// Transient failure past the coast window — retrying may fix it.
    Unreachable,
    /// The session is definitively dead: polling cannot fix it, the UI must
    /// offer reauthorization.
    Revoked,
}

/// Classify a failed poll. `Revoked` when the token store is empty (never
/// logged in, logged out, or cleared after `invalid_grant`) or the token
/// endpoint rejected the grant itself (`Error::OAuth`, only ever a 4xx with
/// an OAuth error body); everything else — 5xx, transport, rate limits — is
/// an outage.
fn session_of(e: &Error) -> Session {
    match e {
        Error::NotLoggedIn | Error::AuthDenied(_) | Error::OAuth { .. } => Session::Revoked,
        _ => Session::Unreachable,
    }
}

#[derive(Serialize, Clone, Debug)]
struct PlaybackEvent {
    /// `None` = authorized but nothing playing, or not logged in.
    state: Option<PlaybackState>,
    /// False when we couldn't reach Spotify / aren't logged in — lets the UI
    /// distinguish "nothing playing" from "no session".
    authorized: bool,
    session: Session,
    /// `state` is the last good snapshot projected to now, not a fresh
    /// answer from Spotify (a transient failure or a between-tracks empty
    /// poll is being coasted through).
    estimated: bool,
    /// Estimated age of `progress_ms` when this event lands (~poll RTT/2).
    /// Feeds the frontend's automatic lyric-timing calibration.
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

/// The event minus `progress_ms` and `staleness_ms`, for change detection:
/// both vary every poll by nature and must not defeat emit suppression.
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

/// The last good snapshot as it should look `age` later: a playing track has
/// advanced (capped at its end), a paused one has not. Re-emitting the raw
/// snapshot would rewind the frontend, which anchors every event at arrival.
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

/// An external seek: `progress` landed far from where the last emitted
/// anchor would have interpolated to by now.
fn progress_jump(progress: u64, emitted: u64, emitted_playing: bool, since_emit: Duration) -> bool {
    let elapsed = if emitted_playing {
        since_emit.as_millis() as i64
    } else {
        0
    };
    (progress as i64 - (emitted as i64 + elapsed)).abs() > PROGRESS_JUMP_MS
}

/// Split the pre-poll wait into the part that must run out untouched (the
/// rate-limit cooldown: a nudge is remembered but polling earlier only
/// prolongs the limit) and the remainder a nudge may cut short.
fn sleep_plan(cadence: Duration, cooldown: Option<Duration>) -> (Duration, Duration) {
    let hard = cooldown.unwrap_or(Duration::ZERO);
    (hard, cadence.saturating_sub(hard))
}

/// Wait out a rate-limit cooldown. Returns whether a nudge arrived meanwhile,
/// so the caller polls right after instead of waiting the cadence too.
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

/// Sleep for the cadence, or until a nudge. Returns whether nudged.
async fn wait_or_nudge(cadence: Duration, notify: &Notify) -> bool {
    tokio::select! {
        _ = tokio::time::sleep(cadence) => false,
        _ = notify.notified() => true,
    }
}

/// Everything the loop remembers between polls to turn one poll result into
/// an event and a cadence.
struct Tracker {
    /// Flicker guard: a single failed/empty poll must not flash the UI into
    /// "nothing playing" while a song is audibly on.
    last_good: Option<(PlaybackState, Instant)>,
    err_streak: u32,
    none_streak: u32,
    /// Poll-cadence confidence: consecutive polls of the same track in the
    /// same play state. Resets on track change, pause/resume, or a nudge.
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

    /// The event for this poll and how long to wait before the next one.
    /// `now` is when the poll answered; `staleness_ms` its ~RTT/2.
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

                // Confidence-decayed cadence: 1s while anything is fresh,
                // stretching to 2s → 3s → 5s as the same track keeps
                // playing undisturbed (the frontend interpolates position
                // locally, so nothing on screen changes cadence-visibly).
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
                // Quiet diagnostic: tier changes only (≤4 lines/track).
                if cadence != self.last_cadence_logged {
                    eprintln!(
                        "[sync] poll cadence {}ms (streak {})",
                        cadence.as_millis(),
                        self.stable_streak
                    );
                    self.last_cadence_logged = cadence;
                }
                // Pre-end wake: never sleep past the track boundary — the
                // next poll lands just after the transition so the next
                // track appears promptly even at the slow cadence.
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
                    // Nothing to coast towards: no poll will succeed until
                    // the user logs in again, so say so at once.
                    self.last_good = None;
                    return (PlaybackEvent::empty(Session::Revoked), POLL_LOGGED_OUT);
                }
                // Transient failure (rate limit, network blip): coast on the
                // last good snapshot and back off exponentially (2s..8s).
                // Capped so the 30s ERROR_GRACE window actually fits several
                // retries before the UI drops to "unreachable".
                let backoff = POLL_PLAYING * 2u32.pow(self.err_streak.min(3));
                // The shared cooldown (spotify::rate_limit_remaining) keeps
                // the loop quiet for Retry-After; here it only decides
                // whether the snapshot will still be fresh enough to coast on
                // when polling is next allowed. Logged so long-session
                // limiting is diagnosable from the console.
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

/// Re-emit the snapshot taken at `at` as of `now`.
fn coast(s: &PlaybackState, at: Instant, now: Instant) -> PlaybackEvent {
    PlaybackEvent {
        state: Some(projected(s, now.duration_since(at))),
        authorized: true,
        session: Session::Ok,
        estimated: true,
        staleness_ms: None,
    }
}

/// Whether Spotify is playing on a computer. Loopback hears whatever this PC
/// outputs: with Spotify on a phone, a speaker or a TV it would only hear
/// unrelated audio. Any computer counts, not just this machine's client by
/// name: the web player here is a computer under another name, and a name
/// that fails to match must never cost the backdrop its music.
fn plays_here(state: Option<&PlaybackState>) -> bool {
    state.is_some_and(|s| {
        s.is_playing
            && s.device.as_ref().is_some_and(|d| d.device_type.eq_ignore_ascii_case("computer"))
    })
}

/// Spawn the background polling loop. Runs for the life of the app.
pub fn start(app: AppHandle, notify: Arc<Notify>) {
    tauri::async_runtime::spawn(async move {
        let mut tracker = Tracker::new();
        // Emit suppression state: what the frontend last saw, and when.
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

            // Loopback exists only to animate the visible ink field. A window
            // on a second monitor remains active even without keyboard focus;
            // only a hidden/minimized window should release the capture.
            let visible = app.get_webview_window("main").is_some_and(|window| {
                window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(true)
            });
            crate::audio::set_capturing(&app, visible && plays_here(event.state.as_ref()));

            // Emit only when something (other than the ever-advancing
            // progress) changed, on an external seek, or on the heartbeat —
            // identical 1s snapshots were pure IPC/parse/set churn.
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

            // Sleep for the cadence, but wake early on a nudge (then settle
            // briefly so the re-poll sees the post-action state). A nudge
            // means the user acted — drop back to the fast cadence. A
            // rate-limit cooldown is waited out in full first; a nudge during
            // it is honored the moment it ends.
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

    /// A tracker that has just seen `state` at `t0`.
    fn primed(state: PlaybackState, t0: Instant) -> Tracker {
        let mut t = Tracker::new();
        let (ev, _) = t.decide(Ok(Some(state)), t0, 20);
        assert_eq!(ev.session, Session::Ok);
        assert!(ev.authorized && !ev.estimated);
        t
    }

    #[test]
    fn capture_follows_playback_on_a_computer_only() {
        let on = |name: &str, kind: &str, here: bool| crate::spotify::Device {
            id: Some(name.into()),
            name: name.into(),
            device_type: kind.into(),
            is_active: true,
            volume_percent: Some(50),
            is_restricted: false,
            supports_volume: true,
            is_this_computer: here,
        };
        let mut s = playing(0, 1000);
        s.device = Some(on("Desk", "Computer", true));
        assert!(plays_here(Some(&s)));
        // The web player here, or a client whose name didn't match.
        s.device = Some(on("Web Player (Edge)", "Computer", false));
        assert!(plays_here(Some(&s)));
        // Spotify on a phone or a speaker: this PC's output is unrelated audio.
        s.device = Some(on("Pixel", "Smartphone", false));
        assert!(!plays_here(Some(&s)));
        s.device = Some(on("Kitchen", "Speaker", false));
        assert!(!plays_here(Some(&s)));
        s.device = None;
        assert!(!plays_here(Some(&s)));
        s.device = Some(on("Desk", "Computer", true));
        s.is_playing = false;
        assert!(!plays_here(Some(&s)));
        assert!(!plays_here(None));
    }

    #[test]
    fn session_classification() {
        assert_eq!(
            session_of(&Error::NotLoggedIn),
            Session::Revoked
        );
        assert_eq!(
            session_of(&Error::OAuth {
                status: 400,
                error: "invalid_client".into(),
                description: None
            }),
            Session::Revoked
        );
        assert_eq!(
            session_of(&Error::AuthDenied("denied".into())),
            Session::Revoked
        );
        assert_eq!(
            session_of(&Error::Status(503, "Service Unavailable".into())),
            Session::Unreachable
        );
        assert_eq!(session_of(&Error::RateLimited(3)), Session::Unreachable);
        assert_eq!(
            session_of(&Error::Other("boom".into())),
            Session::Unreachable
        );
        assert_eq!(
            session_of(&Error::Status(502, String::new())),
            Session::Unreachable
        );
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
        // Nothing left to coast on after a later transient failure either.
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
        // It lasts: that is the state.
        let (ev, _) = t.decide(Ok(Some(itemless.clone())), t0 + secs(2), 0);
        assert!(!ev.estimated && ev.state.as_ref().unwrap().item.is_none());
        let (ev, _) = t.decide(Ok(Some(itemless.clone())), t0 + secs(3), 0);
        assert!(!ev.estimated && ev.state.as_ref().unwrap().item.is_none());

        // The DJ talking is not a transition.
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
        // The raw snapshot would have looked like an 8s backwards seek.
        assert!(progress_jump(10_000, 10_000, true, secs(8)));
        // A paused anchor expects no movement.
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

    #[test]
    fn sleep_plan_waits_out_the_cooldown_before_anything_wakeable() {
        assert_eq!(sleep_plan(secs(8), Some(secs(3))), (secs(3), secs(5)));
        assert_eq!(
            sleep_plan(secs(2), Some(secs(3))),
            (secs(3), Duration::ZERO)
        );
        assert_eq!(sleep_plan(secs(2), None), (Duration::ZERO, secs(2)));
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
        // The nudge was consumed by the cooldown wait, not left as a permit
        // that would cut the next cadence sleep short.
        assert!(!wait_or_nudge(secs(1), &notify).await);
    }

    #[tokio::test(start_paused = true)]
    async fn cadence_sleep_wakes_on_nudge() {
        let notify = Arc::new(Notify::new());
        let n = notify.clone();
        tokio::spawn(async move {
            tokio::time::sleep(secs(1)).await;
            n.notify_one();
        });
        let started = tokio::time::Instant::now();
        assert!(wait_or_nudge(secs(5), &notify).await);
        assert!(started.elapsed() < secs(5));
    }
}
