//! Data models for the Spotify Web API. These derive both `Deserialize` (to
//! parse Spotify responses) and `Serialize` (to hand to the frontend), so the
//! TypeScript types mirror these field-for-field.

use std::collections::HashMap;

use serde::{Deserialize, Deserializer, Serialize};

/// Spotify sends explicit `null` (not just missing keys) for several numeric
/// fields around transitions and while the DJ talks. `#[serde(default)]` only
/// covers a *missing* key; this also maps `null` → default so one nullable
/// field can't fail the whole snapshot.
fn null_to_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::<T>::deserialize(d)?.unwrap_or_default())
}

fn default_true() -> bool {
    true
}

/// `PlaybackState.disallows` is Spotify's `actions.disallows` lifted to the
/// top level: `{"actions": {"disallows": {"pausing": true}}}` → `{"pausing":
/// true}`. A key present with `true` means the action is currently refused;
/// absent means allowed. `None` when `actions` is missing/null.
fn actions_disallows<'de, D>(d: D) -> Result<Option<HashMap<String, bool>>, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    struct Actions {
        #[serde(default)]
        disallows: Option<HashMap<String, bool>>,
    }
    Ok(Option::<Actions>::deserialize(d)?.and_then(|a| a.disallows))
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Image {
    pub url: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Artist {
    pub id: Option<String>,
    pub name: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Album {
    pub id: Option<String>,
    pub name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub images: Vec<Image>,
}

/// A playable item. A podcast episode has no `artists` or `album`: its show
/// stands in as the album (with the episode's artwork, and no id, so nothing
/// links to it) and the show's publisher as the artist.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(from = "RawTrack")]
pub struct Track {
    pub id: Option<String>,
    pub uri: String,
    pub name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub artists: Vec<Artist>,
    pub album: Option<Album>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub duration_ms: u64,
    /// Spotify's explicit flag — drives lyric-candidate scoring (an explicit
    /// track should get uncensored lyrics, not a clean/asterisked variant).
    #[serde(default, deserialize_with = "null_to_default")]
    pub explicit: bool,
}

#[derive(Deserialize)]
struct RawTrack {
    id: Option<String>,
    uri: String,
    name: String,
    #[serde(default, deserialize_with = "null_to_default")]
    artists: Vec<Artist>,
    album: Option<Album>,
    #[serde(default, deserialize_with = "null_to_default")]
    duration_ms: u64,
    #[serde(default, deserialize_with = "null_to_default")]
    explicit: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    images: Vec<Image>,
    show: Option<RawShow>,
}

#[derive(Deserialize)]
struct RawShow {
    name: String,
    publisher: Option<String>,
}

impl From<RawTrack> for Track {
    fn from(r: RawTrack) -> Self {
        let (artists, album) = match r.show {
            Some(show) => (
                show.publisher.into_iter().map(|name| Artist { id: None, name }).collect(),
                Some(Album { id: None, name: show.name, images: r.images }),
            ),
            None => (r.artists, r.album),
        };
        Track {
            id: r.id,
            uri: r.uri,
            name: r.name,
            artists,
            album,
            duration_ms: r.duration_ms,
            explicit: r.explicit,
        }
    }
}

/// A Connect device. Parsed from Spotify's shape (`RawDevice`), so every
/// device, listed or playing, carries `is_this_computer`.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(from = "RawDevice")]
pub struct Device {
    pub id: Option<String>,
    pub name: String,
    pub device_type: String,
    pub is_active: bool,
    pub volume_percent: Option<u32>,
    pub is_restricted: bool,
    pub supports_volume: bool,
    /// The Spotify desktop client running on this machine ([`this_computer`]).
    pub is_this_computer: bool,
}

#[derive(Deserialize)]
struct RawDevice {
    id: Option<String>,
    name: String,
    /// Spotify sends `type`; the frontend contract (types.ts) is
    /// `device_type`. Renaming it on Device itself once renamed it for the
    /// frontend too, and DeviceIcon crashed the app on `undefined.toLowerCase()`.
    #[serde(rename = "type")]
    device_type: String,
    is_active: bool,
    volume_percent: Option<u32>,
    #[serde(default)]
    is_restricted: bool,
    #[serde(default = "default_true")]
    supports_volume: bool,
}

impl From<RawDevice> for Device {
    fn from(d: RawDevice) -> Self {
        Device {
            is_this_computer: named_after(this_computer().as_deref(), &d.device_type, &d.name),
            id: d.id,
            name: d.name,
            device_type: d.device_type,
            is_active: d.is_active,
            volume_percent: d.volume_percent,
            is_restricted: d.is_restricted,
            supports_volume: d.supports_volume,
        }
    }
}

impl Device {
    /// A browser's web player ("Web Player (Microsoft Edge)"). Never an
    /// automatic target: Strata drives the desktop app, and the web player
    /// most likely to be listed is Strata's own page view, which registers
    /// itself while its page is awake (measured 2026-11-01) but never plays
    /// (spotify_view.rs) and is mostly suspended.
    pub fn is_web_player(&self) -> bool {
        self.name.starts_with("Web Player")
    }
}

/// The device name Spotify gives the desktop client on this machine: the
/// machine's own name.
pub fn this_computer() -> Option<String> {
    std::env::var("COMPUTERNAME").ok()
}

/// Whether a device is the desktop client on `machine`: a Computer device
/// named after it (Spotify's default; a renamed device is just another
/// computer). `COMPUTERNAME` is the NetBIOS name, cut to 15 characters,
/// while the client may carry the full host name: at 15, a prefix matches.
fn named_after(machine: Option<&str>, device_type: &str, name: &str) -> bool {
    device_type.eq_ignore_ascii_case("computer")
        && machine.is_some_and(|machine| {
            name.eq_ignore_ascii_case(machine)
                || (machine.len() == 15
                    && name.get(..15).is_some_and(|head| head.eq_ignore_ascii_case(machine)))
        })
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Context {
    pub uri: String,
    #[serde(rename(deserialize = "type"))]
    pub context_type: Option<String>,
}

/// Snapshot of `GET /me/player`. Field names match Spotify's JSON exactly.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PlaybackState {
    pub is_playing: bool,
    #[serde(default, deserialize_with = "null_to_default")]
    pub progress_ms: u64,
    pub shuffle_state: bool,
    pub repeat_state: String,
    pub device: Option<Device>,
    pub item: Option<Track>,
    pub context: Option<Context>,
    /// Spotify's `actions.disallows`, see [`actions_disallows`].
    #[serde(
        default,
        rename(deserialize = "actions"),
        deserialize_with = "actions_disallows"
    )]
    pub disallows: Option<HashMap<String, bool>>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Queue {
    pub currently_playing: Option<Track>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub queue: Vec<Track>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AlbumFull {
    pub id: String,
    pub name: String,
    pub uri: String,
    #[serde(default, deserialize_with = "null_to_default")]
    pub images: Vec<Image>,
    #[serde(default, deserialize_with = "null_to_default")]
    pub artists: Vec<Artist>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Owner {
    pub display_name: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct TracksRef {
    pub total: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct PlaylistSummary {
    pub id: String,
    pub name: String,
    pub uri: String,
    /// Followed/shared playlists can arrive with `"images": null` — a plain
    /// `#[serde(default)]` only covers a MISSING key, so one such playlist
    /// used to fail the whole /me/playlists page.
    #[serde(default, deserialize_with = "null_to_default")]
    pub images: Vec<Image>,
    pub owner: Option<Owner>,
    pub tracks: Option<TracksRef>,
}

/// The current user's profile (`GET /me`).
#[derive(Serialize, Clone, Debug)]
pub struct UserProfile {
    pub id: String,
    pub display_name: Option<String>,
    /// "premium" | "free" | "open" — Option A requires "premium".
    pub product: Option<String>,
    pub image_url: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAYER: &str = r#"{
        "device": {"id": "dev-1", "name": "Kitchen", "type": "Speaker", "is_active": true,
                   "volume_percent": 40, "is_restricted": true, "supports_volume": false},
        "is_playing": true, "progress_ms": 1234, "shuffle_state": false, "repeat_state": "off",
        "item": {"id": "t1", "uri": "spotify:track:t1", "name": "Song", "duration_ms": 200000,
                 "artists": [], "album": null},
        "context": null,
        "actions": {"disallows": {"pausing": true, "skipping_prev": true}}
    }"#;

    #[test]
    fn an_episode_shows_its_artwork_and_show() {
        let t: Track = serde_json::from_str(
            r#"{"id": "e1", "uri": "spotify:episode:e1", "name": "Ep 1", "duration_ms": 1000,
                "images": [{"url": "https://i.scdn.co/image/x", "width": 640, "height": 640}],
                "show": {"name": "The Show", "publisher": "The Network"}}"#,
        )
        .unwrap();
        let album = t.album.unwrap();
        assert_eq!((album.id, album.name.as_str(), album.images.len()), (None, "The Show", 1));
        assert_eq!(t.artists[0].name, "The Network");
    }

    #[test]
    fn capabilities_survive_deserialization() {
        let s: PlaybackState = serde_json::from_str(PLAYER).unwrap();
        let d = s.device.as_ref().unwrap();
        assert!(d.is_restricted);
        assert!(!d.supports_volume);
        assert_eq!(d.volume_percent, Some(40));
        let disallows = s.disallows.as_ref().unwrap();
        assert_eq!(disallows.get("pausing"), Some(&true));
        assert_eq!(disallows.get("skipping_prev"), Some(&true));
        assert_eq!(disallows.get("seeking"), None);

        // The frontend contract: `disallows` at the top level, `device_type`
        // for the device kind.
        let json = serde_json::to_value(&s).unwrap();
        assert_eq!(json["disallows"]["pausing"], true);
        assert!(json.get("actions").is_none());
        assert_eq!(json["device"]["device_type"], "Speaker");
        assert_eq!(json["device"]["is_restricted"], true);
        assert_eq!(json["device"]["supports_volume"], false);
        assert_eq!(json["device"]["is_this_computer"], false);
        assert!(json["device"].get("type").is_none());
    }

    #[test]
    fn this_computer_is_the_computer_named_after_the_machine() {
        assert!(named_after(Some("DESK"), "Computer", "Desk"));
        assert!(named_after(Some("desk"), "computer", "DESK"));
        assert!(!named_after(Some("DESK"), "Computer", "Laptop"), "another PC");
        assert!(!named_after(Some("DESK"), "Speaker", "DESK"), "a speaker named the same");
        assert!(!named_after(None, "Computer", "DESK"), "machine name unknown");
        // A host name past NetBIOS's 15 characters.
        assert!(named_after(Some("ARTHURS-WORKSTA"), "Computer", "Arthurs-Workstation-2"));
        assert!(!named_after(Some("ARTHURS-WORK"), "Computer", "Arthurs-Workstation"), "short names match whole");
    }

    #[test]
    fn a_parsed_device_knows_whether_it_is_this_computer() {
        let parse = |name: &str, kind: &str| -> Device {
            serde_json::from_value(serde_json::json!({
                "id": "d", "name": name, "type": kind, "is_active": false, "volume_percent": 50
            }))
            .unwrap()
        };
        let machine = this_computer();
        let here = parse(machine.as_deref().unwrap_or("UNNAMED"), "Computer");
        assert_eq!(here.is_this_computer, machine.is_some());
        assert!(!parse("Some Other PC", "Computer").is_this_computer);
    }

    #[test]
    fn capabilities_default_when_omitted() {
        let body = r#"{
            "device": {"id": null, "name": "Web", "type": "Computer", "is_active": true, "volume_percent": null},
            "is_playing": false, "progress_ms": null, "shuffle_state": false, "repeat_state": "off",
            "item": null, "context": null
        }"#;
        let s: PlaybackState = serde_json::from_str(body).unwrap();
        let d = s.device.as_ref().unwrap();
        assert!(!d.is_restricted);
        assert!(d.supports_volume);
        assert!(s.disallows.is_none());
        assert_eq!(
            serde_json::to_value(&s).unwrap()["disallows"],
            serde_json::Value::Null
        );
    }

    #[test]
    fn null_actions_or_disallows_mean_none() {
        for actions in ["null", r#"{"disallows": null}"#, "{}"] {
            let body = format!(
                r#"{{"is_playing": true, "progress_ms": 0, "shuffle_state": false,
                     "repeat_state": "off", "device": null, "item": null, "context": null,
                     "actions": {actions}}}"#
            );
            let s: PlaybackState = serde_json::from_str(&body).unwrap();
            assert!(s.disallows.is_none(), "actions = {actions}");
        }
    }
}
