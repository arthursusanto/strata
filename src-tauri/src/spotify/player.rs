//! Playback state, transport controls, devices, and queue.
//! Reference: https://developer.spotify.com/documentation/web-api/reference/#/operations
//! (the `/me/player` family).
//!
//! Starts are confirmed, not trusted. Spotify answers 204 to starts the
//! desktop client then drops: since October 2026 a bare `uris` list (1, 2
//! or 50 URIs, with or without a device id, offset or position) leaves the
//! client stopped with nothing loaded, while a `context_uri` start plays. So
//! nothing here starts a `uris` list, and every start reads `GET /me/player`
//! until what it asked for is playing.

use std::time::Duration;

use reqwest::Method;
use serde::Deserialize;
use serde_json::json;
use tokio::time::{sleep, Instant};

use super::models::{Device, PlaybackState, Queue};
use super::{api_get, api_get_opt, api_send};
use crate::error::Error;

/// Current playback. `Ok(None)` means authorized but nothing is active.
pub async fn get_playback() -> Result<Option<PlaybackState>, Error> {
    api_get_opt("/me/player", &[("additional_types", "track,episode")]).await
}

pub async fn resume() -> Result<(), Error> {
    api_send(Method::PUT, "/me/player/play", &[], None).await
}

/// Resume, confirmed: Spotify accepts a resume with nothing loaded (200)
/// and plays nothing, which a revive must not take for success.
pub async fn resume_confirmed() -> Result<(), Error> {
    resume().await?;
    confirm(Expect::Playing).await.map(drop)
}

pub async fn pause() -> Result<(), Error> {
    api_send(Method::PUT, "/me/player/pause", &[], None).await
}

pub async fn next_track() -> Result<(), Error> {
    api_send(Method::POST, "/me/player/next", &[], None).await
}

pub async fn previous_track() -> Result<(), Error> {
    api_send(Method::POST, "/me/player/previous", &[], None).await
}

pub async fn seek(position_ms: u64) -> Result<(), Error> {
    let pos = position_ms.to_string();
    api_send(Method::PUT, "/me/player/seek", &[("position_ms", &pos)], None).await
}

pub async fn set_volume(percent: u32) -> Result<(), Error> {
    let pct = percent.min(100).to_string();
    api_send(Method::PUT, "/me/player/volume", &[("volume_percent", &pct)], None).await
}

pub async fn set_shuffle(state: bool) -> Result<(), Error> {
    let s = if state { "true" } else { "false" };
    api_send(Method::PUT, "/me/player/shuffle", &[("state", s)], None).await
}

/// `state` is one of "off" | "track" | "context".
pub async fn set_repeat(state: &str) -> Result<(), Error> {
    api_send(Method::PUT, "/me/player/repeat", &[("state", state)], None).await
}

pub async fn transfer(device_id: &str, play: bool) -> Result<(), Error> {
    let body = json!({ "device_ids": [device_id], "play": play });
    api_send(Method::PUT, "/me/player", &[], Some(body)).await
}

pub async fn add_to_queue(uri: &str) -> Result<(), Error> {
    api_send(Method::POST, "/me/player/queue", &[("uri", uri)], None).await
}

/// Start a context (album/playlist/artist/show). `offset_position`
/// optionally jumps to the Nth item. `device_id` as for
/// [`play_context_track`].
pub async fn play_context(
    context_uri: &str,
    offset_position: Option<u32>,
    device_id: Option<&str>,
) -> Result<(), Error> {
    let mut body = serde_json::Map::new();
    body.insert("context_uri".into(), json!(context_uri));
    if let Some(pos) = offset_position {
        body.insert("offset".into(), json!({ "position": pos }));
    }
    let query: Vec<(&str, &str)> = device_id.map(|id| ("device_id", id)).into_iter().collect();
    api_send(
        Method::PUT,
        "/me/player/play",
        &query,
        Some(serde_json::Value::Object(body)),
    )
    .await?;
    confirm(Expect::Context(context_uri)).await.map(drop)
}

/// Start a context at a specific track or episode (offset by URI), on
/// `device_id` if given (it need not be active: an account whose session
/// Spotify dropped has no active device, and a transfer may not revive it),
/// else on the active device, `position_ms` into it if given (so a resumed
/// track doesn't blip its opening first). Returns the context Spotify reports
/// while playing it, which is not always the one asked for: Liked Songs,
/// started as `spotify:user:<id>:collection`, comes back as a playlist.
pub async fn play_context_track(
    context_uri: &str,
    track_uri: &str,
    device_id: Option<&str>,
    position_ms: Option<u64>,
) -> Result<Option<String>, Error> {
    let mut body = json!({ "context_uri": context_uri, "offset": { "uri": track_uri } });
    if let Some(pos) = position_ms {
        body["position_ms"] = json!(pos);
    }
    let query: Vec<(&str, &str)> = device_id.map(|id| ("device_id", id)).into_iter().collect();
    api_send(Method::PUT, "/me/player/play", &query, Some(body)).await?;
    let state = confirm(Expect::Item(track_uri)).await?;
    // A client that ignored the position started from the top: seek there.
    // Best-effort: the start itself succeeded.
    if let Some(pos) = position_ms.filter(|&pos| missed_position(state.progress_ms, pos)) {
        if let Err(e) = seek(pos).await {
            eprintln!("[strata] seek after start failed: {e}");
        }
    }
    Ok(state.context.map(|c| c.uri))
}

/// Whether a start asked to begin at `wanted` began well short of it.
fn missed_position(progress_ms: u64, wanted: u64) -> bool {
    progress_ms + 2_500 < wanted
}

/// Play one track or episode (on `device_id`, at `position_ms`, as for
/// [`play_context_track`]). A bare `uris` start no longer plays (see the
/// module docs), so it starts inside its own album or show, which then plays
/// on after it.
pub async fn play_track(
    uri: &str,
    device_id: Option<&str>,
    position_ms: Option<u64>,
) -> Result<(), Error> {
    let context = home_context(uri).await?;
    play_context_track(&context, uri, device_id, position_ms).await.map(drop)
}

/// The album a track is on, or the show an episode is from.
async fn home_context(uri: &str) -> Result<String, Error> {
    #[derive(Deserialize)]
    struct Ref {
        uri: String,
    }
    #[derive(Deserialize)]
    struct TrackRef {
        album: Ref,
    }
    #[derive(Deserialize)]
    struct EpisodeRef {
        show: Ref,
    }
    let is_id = |id: &str| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric());
    match uri.split(':').collect::<Vec<_>>()[..] {
        ["spotify", "track", id] if is_id(id) => {
            let track: TrackRef = api_get(&format!("/tracks/{id}"), &[]).await?;
            Ok(track.album.uri)
        }
        ["spotify", "episode", id] if is_id(id) => {
            let episode: EpisodeRef = api_get(&format!("/episodes/{id}"), &[]).await?;
            Ok(episode.show.uri)
        }
        _ => Err(Error::Other(format!("not a track or episode: {uri}"))),
    }
}

/// How long a start gets to show up in `GET /me/player`, and how often to
/// look. On the desktop client a start shows up 0.4-0.6 s after the request
/// (a read at 0.3 s still shows what played before).
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(5);
const CONFIRM_POLL: Duration = Duration::from_millis(300);

/// What `GET /me/player` must show for a start to count.
#[derive(Clone, Copy, Debug)]
enum Expect<'a> {
    /// This track or episode, playing.
    Item(&'a str),
    /// This context, playing. An artist context comes back with no context
    /// at all, so for one, a track of that artist's playing with none counts.
    Context(&'a str),
    /// Anything playing (a resume).
    Playing,
}

#[derive(Debug, PartialEq)]
enum Verdict {
    Started,
    Waiting,
    Failed,
}

fn verdict(state: Option<&PlaybackState>, expect: Expect) -> Verdict {
    let Some(state) = state else {
        return match expect {
            Expect::Playing => Verdict::Failed,
            _ => Verdict::Waiting,
        };
    };
    let Some(item) = state.item.as_ref() else {
        // No track: a start may still be loading. A resume plays all the
        // same while the DJ talks between songs (it reports no track, seen
        // natively 2026-10-26): that is the resumed session, not a failed
        // resume. Paused with nothing loaded, it has nothing to play.
        return match expect {
            Expect::Playing if state.is_playing => Verdict::Started,
            Expect::Playing if state.context.is_none() => Verdict::Failed,
            _ => Verdict::Waiting,
        };
    };
    let shown = match expect {
        Expect::Item(uri) => item.uri == uri,
        Expect::Context(uri) => match &state.context {
            Some(context) => context.uri == uri,
            None => uri
                .strip_prefix("spotify:artist:")
                .is_some_and(|id| item.artists.iter().any(|a| a.id.as_deref() == Some(id))),
        },
        Expect::Playing => true,
    };
    if state.is_playing && shown {
        Verdict::Started
    } else {
        Verdict::Waiting
    }
}

/// Read playback until it shows `expect`; the state it was seen in.
async fn confirm(expect: Expect<'_>) -> Result<PlaybackState, Error> {
    let deadline = Instant::now() + CONFIRM_TIMEOUT;
    loop {
        sleep(CONFIRM_POLL).await;
        let read = get_playback().await;
        if let Some(done) = settle(read, expect, Instant::now() >= deadline) {
            return done;
        }
    }
}

/// What one read during [`confirm`] means; `None` = read again. A failed
/// read is read through: one bad GET must not report a start that played as
/// failed. Only a dead session (as the sync loop's `session_of` sees it) is
/// final at once. At the deadline the last read decides.
fn settle(
    read: Result<Option<PlaybackState>, Error>,
    expect: Expect,
    past_deadline: bool,
) -> Option<Result<PlaybackState, Error>> {
    let state = match read {
        Err(e @ (Error::NotLoggedIn | Error::AuthDenied(_) | Error::OAuth { .. })) => {
            return Some(Err(e))
        }
        Err(e) => return past_deadline.then_some(Err(e)),
        Ok(state) => state,
    };
    match (verdict(state.as_ref(), expect), state) {
        (Verdict::Started, Some(state)) => Some(Ok(state)),
        (Verdict::Failed, _) => Some(Err(Error::NotStarted)),
        _ => past_deadline.then_some(Err(Error::NotStarted)),
    }
}

pub async fn get_devices() -> Result<Vec<Device>, Error> {
    #[derive(Deserialize)]
    struct DevicesResponse {
        devices: Vec<Device>,
    }
    let resp: DevicesResponse = api_get("/me/player/devices", &[]).await?;
    Ok(resp.devices)
}

pub async fn get_queue() -> Result<Queue, Error> {
    api_get("/me/player/queue", &[]).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(is_playing: bool, item: Option<&str>, context: Option<&str>) -> PlaybackState {
        serde_json::from_value(json!({
            "is_playing": is_playing, "progress_ms": 0, "shuffle_state": false,
            "repeat_state": "off", "device": null,
            "item": item.map(|uri| json!({
                "id": null, "uri": uri, "name": "Song", "duration_ms": 1,
                "artists": [{"id": "Art1st", "name": "Artist"}], "album": null
            })),
            "context": context.map(|uri| json!({"uri": uri, "type": null})),
        }))
        .unwrap()
    }

    const T: &str = "spotify:track:T";
    const AL: &str = "spotify:album:A";

    #[test]
    fn a_start_that_ignored_its_position_is_caught() {
        assert!(missed_position(400, 42_000), "began at the top");
        assert!(!missed_position(42_300, 42_000), "began where asked");
        assert!(!missed_position(40_000, 42_000), "close enough: no second seek");
    }

    #[test]
    fn a_start_counts_once_its_item_plays() {
        let v = |s: PlaybackState| verdict(Some(&s), Expect::Item(T));
        assert_eq!(v(state(true, Some(T), Some(AL))), Verdict::Started);
        assert_eq!(v(state(true, Some(T), None)), Verdict::Started);
        // What played before (still showing at 0.3 s), loaded but stopped, or
        // the empty client a dropped `uris` start leaves: not yet.
        assert_eq!(v(state(true, Some("spotify:track:Before"), Some(AL))), Verdict::Waiting);
        assert_eq!(v(state(false, Some(T), Some(AL))), Verdict::Waiting);
        assert_eq!(v(state(false, None, None)), Verdict::Waiting);
        assert_eq!(verdict(None, Expect::Item(T)), Verdict::Waiting);
    }

    #[test]
    fn a_context_start_counts_once_the_context_plays() {
        let v = |s: PlaybackState, uri| verdict(Some(&s), Expect::Context(uri));
        assert_eq!(v(state(true, Some(T), Some(AL)), AL), Verdict::Started);
        assert_eq!(v(state(true, Some(T), Some("spotify:album:B")), AL), Verdict::Waiting);
        assert_eq!(v(state(false, Some(T), Some(AL)), AL), Verdict::Waiting);
        assert_eq!(v(state(true, Some(T), None), AL), Verdict::Waiting);
        // An artist context is reported as none: that artist's track counts.
        assert_eq!(v(state(true, Some(T), None), "spotify:artist:Art1st"), Verdict::Started);
        assert_eq!(v(state(true, Some(T), None), "spotify:artist:Other"), Verdict::Waiting);
        assert_eq!(v(state(true, Some(T), Some(AL)), "spotify:artist:Art1st"), Verdict::Waiting);
    }

    #[test]
    fn a_resume_needs_something_loaded() {
        let v = |s: Option<PlaybackState>| verdict(s.as_ref(), Expect::Playing);
        assert_eq!(v(Some(state(true, Some(T), None))), Verdict::Started);
        assert_eq!(v(Some(state(false, Some(T), None))), Verdict::Waiting);
        // Spotify accepts a resume of an empty client, which plays nothing.
        assert_eq!(v(Some(state(false, None, None))), Verdict::Failed);
        assert_eq!(v(None), Verdict::Failed);
    }

    #[test]
    fn a_failed_read_is_read_through_until_the_deadline() {
        let item = Expect::Item(T);
        let blip = || Err(Error::Status(502, String::new()));
        assert!(settle(blip(), item, false).is_none());
        assert!(settle(Err(Error::RateLimited(1)), item, false).is_none());
        // The start still counts once a later read shows it.
        let started = settle(Ok(Some(state(true, Some(T), Some(AL)))), item, false);
        assert!(matches!(started, Some(Ok(s)) if s.is_playing));
        // At the deadline the last read decides: its error, or NotStarted.
        assert!(matches!(settle(blip(), item, true), Some(Err(Error::Status(502, _)))));
        let waiting = Ok(Some(state(true, Some("spotify:track:Before"), Some(AL))));
        assert!(matches!(settle(waiting, item, true), Some(Err(Error::NotStarted))));
        assert!(matches!(settle(Ok(None), item, true), Some(Err(Error::NotStarted))));
        assert!(settle(Ok(None), item, false).is_none());
        // A resume of an empty client is still final at once.
        assert!(matches!(
            settle(Ok(Some(state(false, None, None))), Expect::Playing, false),
            Some(Err(Error::NotStarted))
        ));
    }

    #[test]
    fn a_dead_session_ends_the_wait_at_once() {
        let item = Expect::Item(T);
        let gone = settle(Err(Error::NotLoggedIn), item, false);
        assert!(matches!(gone, Some(Err(Error::NotLoggedIn))));
        let rejected = Err(Error::OAuth {
            status: 400,
            error: "invalid_grant".into(),
            description: None,
        });
        assert!(matches!(settle(rejected, item, false), Some(Err(Error::OAuth { .. }))));
        let denied = Err(Error::AuthDenied("denied".into()));
        assert!(matches!(settle(denied, item, false), Some(Err(Error::AuthDenied(_)))));
    }

    #[test]
    fn a_resumed_dj_counts_while_it_talks() {
        const DJ: &str = "spotify:playlist:37i9dQZF1EYkqdzj48dyYq";
        let v = |s: PlaybackState| verdict(Some(&s), Expect::Playing);
        // The DJ talking reports its context and no track.
        assert_eq!(v(state(true, None, Some(DJ))), Verdict::Started);
        // Paused between songs: the resume may not have landed yet.
        assert_eq!(v(state(false, None, Some(DJ))), Verdict::Waiting);
        // A start still loading isn't affected.
        assert_eq!(verdict(Some(&state(true, None, Some(DJ))), Expect::Item(T)), Verdict::Waiting);
    }
}
