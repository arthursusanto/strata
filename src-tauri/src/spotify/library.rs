//! Search, the user's playlists, playlist contents, and saved tracks.

use serde::Deserialize;

use super::api_get;
use super::models::{AlbumFull, PlaylistSummary, Track};
use crate::error::Error;

/// A Spotify "paging object": the items plus the listing's declared total
/// (absent on some dev-tier endpoints).
#[derive(Deserialize)]
struct Paging<T> {
    #[serde(default = "Vec::new")]
    items: Vec<T>,
    #[serde(default)]
    total: Option<u32>,
}

/// One fetched slice of a listing. `next_offset` is the raw offset to ask
/// for next (None when the listing ended); raw because dropped rows (nulls,
/// unparseable entries) still occupy positions on Spotify's side.
#[derive(serde::Serialize, Clone, Debug)]
pub struct Page<T> {
    pub items: Vec<T>,
    pub total: Option<u32>,
    pub next_offset: Option<u32>,
}

/// Where the next page starts once `got` raw rows arrived for a `page`-sized
/// request that ended at raw `offset`: None when Spotify returned a short
/// page or `total` says the listing is exhausted.
fn next_offset(offset: u32, got: usize, page: u32, total: Option<u32>) -> Option<u32> {
    if got < page as usize || total.is_some_and(|t| offset >= t) {
        None
    } else {
        Some(offset)
    }
}

pub async fn my_playlists(limit: u32, offset: u32) -> Result<Page<PlaylistSummary>, Error> {
    // Spotify caps each page at 50; page from `offset` until `limit` or the
    // listing ends so users with 51+ playlists aren't silently truncated.
    // Items parse leniently (like /search): Spotify can return `null` or
    // otherwise unparseable entries for followed playlists, and one bad row
    // must not empty the whole library.
    let limit = limit.clamp(1, 2000) as usize;
    let mut out: Vec<PlaylistSummary> = Vec::new();
    let mut offset = offset; // raw rows seen, including dropped ones
    let mut total = None;
    let next = loop {
        let page = 50.min((limit - out.len()).max(1) as u32);
        let paging: Paging<serde_json::Value> = api_get(
            "/me/playlists",
            &[
                ("limit", &page.to_string()),
                ("offset", &offset.to_string()),
            ],
        )
        .await?;
        let got = paging.items.len();
        offset += got as u32;
        total = paging.total.or(total);
        for item in paging.items {
            match serde_json::from_value::<Option<PlaylistSummary>>(item) {
                Ok(Some(p)) => out.push(p),
                Ok(None) => {}
                Err(e) => eprintln!("[strata] dropped unparseable playlist row: {e}"),
            }
        }
        let next = next_offset(offset, got, page, total);
        if next.is_none() || out.len() >= limit {
            break next;
        }
    };
    Ok(Page {
        items: out,
        total,
        next_offset: next,
    })
}

/// `GET /me/albums` — the user's saved ("favorited") albums. Rows wrap the
/// album (`{added_at, album}`); the dev-mode API tier may rename the wrapper
/// key to `item` the way it does for playlist tracks, so accept both.
pub async fn saved_albums(limit: u32, offset: u32) -> Result<Page<AlbumFull>, Error> {
    #[derive(Deserialize)]
    struct AlbumItem {
        #[serde(default)]
        album: Option<AlbumFull>,
        #[serde(default)]
        item: Option<AlbumFull>,
    }
    let limit = limit.clamp(1, 2000) as usize;
    let mut out: Vec<AlbumFull> = Vec::new();
    let mut offset = offset;
    let mut total = None;
    let next = loop {
        let page = 50.min((limit - out.len()).max(1) as u32);
        let paging: Paging<serde_json::Value> = api_get(
            "/me/albums",
            &[
                ("limit", &page.to_string()),
                ("offset", &offset.to_string()),
            ],
        )
        .await?;
        let got = paging.items.len();
        offset += got as u32;
        total = paging.total.or(total);
        for item in paging.items {
            match serde_json::from_value::<AlbumItem>(item) {
                Ok(a) => {
                    if let Some(album) = a.album.or(a.item) {
                        out.push(album);
                    }
                }
                Err(e) => eprintln!("[strata] dropped unparseable saved-album row: {e}"),
            }
        }
        let next = next_offset(offset, got, page, total);
        if next.is_none() || out.len() >= limit {
            break next;
        }
    };
    Ok(Page {
        items: out,
        total,
        next_offset: next,
    })
}

/// Wrapper for endpoints whose items hold an optional playable. The standard
/// tier calls it `track`; the dev tier's `/items` endpoint calls it `item`.
#[derive(Deserialize)]
struct TrackItem {
    #[serde(default)]
    track: Option<Track>,
    #[serde(default)]
    item: Option<Track>,
}

/// A page plus the listing's declared total (when Spotify includes one).
#[derive(Deserialize)]
struct TotaledPaging {
    #[serde(default = "Vec::new")]
    items: Vec<TrackItem>,
    #[serde(default)]
    total: Option<u32>,
}

/// The playable tracks of one page, each with its RAW position in the
/// listing (the page's `offset` plus its index). Null/unavailable items are
/// dropped but keep their slot, so a track's position is what Spotify's
/// `offset.position` expects even after earlier rows vanished.
fn page_tracks(items: Vec<TrackItem>, offset: u32) -> impl Iterator<Item = (u32, Track)> {
    items
        .into_iter()
        .enumerate()
        .filter_map(move |(i, item)| item.track.or(item.item).map(|t| (offset + i as u32, t)))
}

/// Tracks collected from a listing, with what we learned about it.
struct TrackPage {
    tracks: Vec<Track>,
    /// Raw listing position of each track (parallel to `tracks`).
    positions: Vec<u32>,
    total: Option<u32>,
    next_offset: Option<u32>,
}

/// Fetch a track-list endpoint page by page (Spotify caps each page at
/// `page_max`) from `offset` until `limit` tracks are collected or the
/// listing ends.
async fn paged_tracks(path: &str, limit: u32, offset: u32, page_max: u32) -> Result<TrackPage, Error> {
    let limit = limit.clamp(1, 2000) as usize;
    let mut tracks: Vec<Track> = Vec::new();
    let mut positions: Vec<u32> = Vec::new();
    let mut total: Option<u32> = None;
    let mut offset = offset; // raw items seen, including null tracks
    let next = loop {
        let page = page_max.min((limit - tracks.len()).max(1) as u32);
        let paging: TotaledPaging = api_get(
            path,
            &[
                ("limit", &page.to_string()),
                ("offset", &offset.to_string()),
            ],
        )
        .await?;
        let got = paging.items.len();
        total = paging.total.or(total);
        for (pos, track) in page_tracks(paging.items, offset) {
            positions.push(pos);
            tracks.push(track);
        }
        offset += got as u32;
        let next = next_offset(offset, got, page, total);
        if next.is_none() || tracks.len() >= limit {
            break next;
        }
    };
    Ok(TrackPage {
        tracks,
        positions,
        total,
        next_offset: next,
    })
}

/// Playlist tracks plus what we learned about the listing.
#[derive(serde::Serialize, Clone, Debug)]
pub struct PlaylistTracks {
    pub tracks: Vec<Track>,
    /// Each track's raw position in the playlist (parallel to `tracks`), for
    /// `offset.position` playback — a playlist can hold the same URI twice,
    /// and the displayed index drifts once unavailable rows are dropped.
    pub positions: Vec<u32>,
    /// True when Spotify refuses to enumerate this playlist for this app tier
    /// (third-party/editorial playlists in development mode). Playback of the
    /// playlist context still works — only LISTING is blocked.
    pub restricted: bool,
    /// The listing's declared total, when known (dev-tier /me/playlists omits
    /// `tracks.total`, so this is the only reliable count source).
    pub total: Option<u32>,
    /// Raw offset of the next page, None when the listing ended.
    pub next_offset: Option<u32>,
}

impl From<TrackPage> for PlaylistTracks {
    fn from(p: TrackPage) -> Self {
        PlaylistTracks {
            tracks: p.tracks,
            positions: p.positions,
            restricted: false,
            total: p.total,
            next_offset: p.next_offset,
        }
    }
}

pub async fn playlist_tracks(playlist_id: &str, limit: u32, offset: u32) -> Result<PlaylistTracks, Error> {
    // Standard path first: full server-side paging when the app tier allows it.
    let path = format!("/playlists/{playlist_id}/tracks");
    let fallback = match paged_tracks(&path, limit, offset, 100).await {
        Ok(page) => return Ok(page.into()),
        // Development-mode apps: Spotify 403s /tracks for ALL playlists (even
        // the user's own). The undocumented `/items` twin — the endpoint the
        // full playlist object's own `next` URL points at — DOES page
        // correctly for the user's playlists (verified live 2026-07-23).
        Err(Error::Status(403, _)) => paged_tracks(
            &format!("/playlists/{playlist_id}/items"),
            limit,
            offset,
            100,
        )
        .await,
        Err(e) => return Err(e),
    };
    match fallback {
        Ok(page) => Ok(page.into()),
        // /items 403 too: a playlist owned by someone else — this tier cannot
        // list its tracks at all. Report that instead of a fake empty list.
        Err(Error::Status(403, _)) => Ok(PlaylistTracks {
            tracks: Vec::new(),
            positions: Vec::new(),
            restricted: true,
            total: None,
            next_offset: None,
        }),
        Err(e) => Err(e),
    }
}

pub async fn saved_tracks(limit: u32) -> Result<Vec<Track>, Error> {
    Ok(paged_tracks("/me/tracks", limit, 0, 50).await?.tracks)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn positions_skip_null_items() {
        let body = r#"{"items":[
            {"track":{"id":"a","uri":"spotify:track:a","name":"A"}},
            {"track":null},
            {"item":{"id":"c","uri":"spotify:track:c","name":"C"}},
            {"track":{"id":"a","uri":"spotify:track:a","name":"A again"}}
        ],"total":4}"#;
        let paging: TotaledPaging = serde_json::from_str(body).unwrap();
        assert_eq!(paging.total, Some(4));
        let (positions, tracks): (Vec<u32>, Vec<Track>) = page_tracks(paging.items, 100).unzip();
        assert_eq!(positions, vec![100, 102, 103]);
        let uris: Vec<&str> = tracks.iter().map(|t| t.uri.as_str()).collect();
        assert_eq!(uris, vec!["spotify:track:a", "spotify:track:c", "spotify:track:a"]);
    }

    #[test]
    fn next_offset_follows_total_and_short_pages() {
        assert_eq!(next_offset(50, 50, 50, Some(130)), Some(50));
        assert_eq!(next_offset(130, 30, 50, Some(130)), None);
        assert_eq!(next_offset(100, 50, 50, Some(100)), None);
        assert_eq!(next_offset(100, 50, 50, None), Some(100));
    }
}
