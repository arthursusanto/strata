//! lrclib.net provider — free, community-sourced, no key. Usually line-level
//! (standard LRC); occasionally plain text. Also handles Enhanced LRC
//! (`<mm:ss.xx>` per-word tags) if a source ever returns it.

use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Deserialize;

use super::choose::{self, Candidate};
use super::{LyricLine, LyricWord, Lyrics};
use crate::error::Error;

const LRCLIB_BASE: &str = "https://lrclib.net/api";
const TIMEOUT: Duration = Duration::from_secs(10);
const USER_AGENT: &str = "Strata (https://github.com/arthursusanto/strata)";

#[derive(Deserialize)]
struct LrcLibItem {
    /// The record id: the version's identity, fetchable at `/get/{id}`.
    #[serde(default)]
    id: Option<i64>,
    #[serde(rename = "syncedLyrics")]
    synced_lyrics: Option<String>,
    #[serde(rename = "plainLyrics")]
    plain_lyrics: Option<String>,
    /// Track length in seconds — used to score how well a search candidate
    /// matches the playing version (album vs single vs remaster). Many
    /// records are copies of one timing filed under other albums with other
    /// lengths, so this is a claim, not proof (see `choose`).
    #[serde(default)]
    duration: Option<f64>,
}

/// Candidates gathered for a track. `failure` is set when a request could not
/// be completed (transport error, unreadable body, or an error status other
/// than 404): whatever was collected before it is still in `candidates`, but
/// the answer is incomplete.
pub struct Fetched {
    pub candidates: Vec<Candidate>,
    pub failure: Option<Error>,
}

/// One process-wide client so per-track lookups reuse the lrclib connection.
fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        let mut builder = reqwest::Client::builder();
        if cfg!(test) {
            builder = builder.no_proxy(); // tests talk to loopback listeners
        }
        builder.build().expect("reqwest client")
    })
}

/// Where requests go and how long they may take. Tests point this at a local
/// listener with a short timeout.
fn endpoint() -> (String, Duration) {
    #[cfg(test)]
    if let Some(e) = test_endpoint().lock().unwrap().clone() {
        return e;
    }
    (LRCLIB_BASE.to_string(), TIMEOUT)
}

#[cfg(test)]
pub(super) fn test_endpoint() -> &'static std::sync::Mutex<Option<(String, Duration)>> {
    static ENDPOINT: std::sync::Mutex<Option<(String, Duration)>> = std::sync::Mutex::new(None);
    &ENDPOINT
}

/// Gather scoreable candidates: the exact-metadata `/get` record first, then
/// (when `need_search` says the exact hit isn't good enough — missing,
/// unsynced, or censored for an explicit track) the first `search_limit`
/// `/search` results (the API returns at most 20; `usize::MAX` = all of them)
/// with their duration deltas.
pub async fn fetch_candidates(
    track_name: &str,
    artist_name: &str,
    album_name: &str,
    duration_ms: u64,
    search_limit: usize,
    need_search: impl Fn(&[Candidate]) -> bool,
) -> Fetched {
    let duration_s = (duration_ms / 1000).to_string();
    let mut candidates: Vec<Candidate> = Vec::new();
    let mut failure = None;

    let exact = request::<LrcLibItem>(
        "get",
        &[
            ("track_name", track_name),
            ("artist_name", artist_name),
            ("album_name", album_name),
            ("duration", &duration_s),
        ],
    )
    .await;
    match exact {
        Ok(Some(item)) => candidates.extend(candidate(&item, duration_ms, true)),
        Ok(None) => {}
        Err(e) => failure = Some(e),
    }

    if need_search(&candidates) {
        let found = request::<Vec<LrcLibItem>>(
            "search",
            &[("track_name", track_name), ("artist_name", artist_name)],
        )
        .await;
        match found {
            Ok(items) => {
                for item in items.unwrap_or_default().into_iter().take(search_limit) {
                    candidates.extend(candidate(&item, duration_ms, false));
                }
            }
            Err(e) => failure = Some(e),
        }
    }
    Fetched {
        candidates,
        failure,
    }
}

/// One record by its id (a remembered version). `Ok(None)` = it is gone.
pub async fn by_id(id: &str, duration_ms: u64) -> Result<Option<Candidate>, Error> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }
    let item = request::<LrcLibItem>(&format!("get/{id}"), &[]).await?;
    Ok(item.and_then(|item| candidate(&item, duration_ms, false)))
}

/// A record as a candidate. `/get` matched on our duration (within 2 s), so
/// an exact record without a length counts as a fit.
fn candidate(item: &LrcLibItem, duration_ms: u64, exact: bool) -> Option<Candidate> {
    let track_s = duration_ms as f64 / 1000.0;
    let delta = item
        .duration
        .map(|d| (d - track_s).round() as i64)
        .or(exact.then_some(0));
    Some(Candidate {
        lyrics: to_lyrics(item)?,
        duration_delta_s: delta,
        exact,
        explicit: None,
    })
}

/// One lrclib GET. `Ok(None)` = 404, the API's "no such record" answer.
/// Errors are sanitized of the URL (its query holds the track metadata).
async fn request<T: DeserializeOwned>(
    path: &str,
    query: &[(&str, &str)],
) -> Result<Option<T>, Error> {
    let (base, timeout) = endpoint();
    let resp = http()
        .get(format!("{base}/{path}"))
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .query(query)
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| super::transport_error("lrclib", &e))?;
    let status = resp.status();
    let text = resp
        .text()
        .await
        .map_err(|e| super::transport_error("lrclib", &e))?;
    #[cfg(test)]
    super::audit::record(path, query, status.as_u16(), &text);
    if status.is_success() {
        let item = serde_json::from_str(&text)
            .map_err(|_| Error::Other("lrclib: unreadable response".into()))?;
        Ok(Some(item))
    } else if status == reqwest::StatusCode::NOT_FOUND {
        Ok(None)
    } else {
        Err(Error::Other(format!("lrclib: http {}", status.as_u16())))
    }
}

fn to_lyrics(item: &LrcLibItem) -> Option<Lyrics> {
    let id = item.id.map(|i| i.to_string()).unwrap_or_default();
    if let Some(synced) = item.synced_lyrics.as_deref().filter(|s| !s.trim().is_empty()) {
        let lines = parse_lrc(synced);
        if !lines.is_empty() {
            let word_synced = lines.iter().any(|l| l.words.is_some());
            return Some(Lyrics {
                synced: true,
                word_synced,
                version: choose::version("lrclib", id, &lines, true),
                lines,
                source: "lrclib".into(),
                partial: false,
                legacy: false,
            });
        }
    }

    if let Some(plain) = item.plain_lyrics.as_deref().filter(|s| !s.trim().is_empty()) {
        let lines: Vec<LyricLine> = plain
            .lines()
            .map(|l| LyricLine {
                time_ms: None,
                text: l.to_string(),
                words: None,
                end_ms: None,
            })
            .collect();
        return Some(Lyrics {
            synced: false,
            word_synced: false,
            version: choose::version("lrclib", id, &lines, false),
            lines,
            source: "lrclib".into(),
            partial: false,
            legacy: false,
        });
    }

    None
}

/// Parse an LRC blob. Supports standard line-level `[mm:ss.xx]` and Enhanced LRC
/// with inline per-word `<mm:ss.xx>` tags.
fn parse_lrc(input: &str) -> Vec<LyricLine> {
    let mut lines = Vec::new();

    for raw in input.lines() {
        let (stamps, rest) = extract_line_tags(raw);
        let (text, words) = parse_word_tags(rest);

        if let Some(words) = words {
            let time_ms = words
                .first()
                .map(|w| w.time_ms)
                .or_else(|| stamps.first().copied());
            lines.push(LyricLine {
                time_ms,
                text,
                words: Some(words),
                end_ms: None,
            });
        } else {
            for ms in stamps {
                lines.push(LyricLine {
                    time_ms: Some(ms),
                    text: text.clone(),
                    words: None,
                    end_ms: None,
                });
            }
        }
    }

    lines.sort_by_key(|l| l.time_ms.unwrap_or(0));
    lines
}

fn extract_line_tags(line: &str) -> (Vec<u64>, &str) {
    let mut stamps = Vec::new();
    let mut rest = line;
    while rest.starts_with('[') {
        let Some(close) = rest.find(']') else { break };
        if let Some(ms) = parse_timestamp(&rest[1..close]) {
            stamps.push(ms);
        }
        rest = &rest[close + 1..];
    }
    (stamps, rest)
}

fn parse_word_tags(content: &str) -> (String, Option<Vec<LyricWord>>) {
    if !content.contains('<') {
        return (content.trim().to_string(), None);
    }

    let mut words = Vec::new();
    let mut segments = content.split('<');
    let lead = segments.next().unwrap_or("").to_string();

    for seg in segments {
        if let Some((tag, word)) = seg.split_once('>') {
            if let Some(ms) = parse_timestamp(tag) {
                words.push(LyricWord {
                    time_ms: ms,
                    text: word.to_string(),
                });
            }
        }
    }

    if words.is_empty() {
        return (content.trim().to_string(), None);
    }

    let mut text = lead;
    for w in &words {
        text.push_str(&w.text);
    }
    (text.trim().to_string(), Some(words))
}

/// Parse "mm:ss.xx" / "mm:ss.xxx" / "mm:ss" into milliseconds.
fn parse_timestamp(tag: &str) -> Option<u64> {
    let (min_str, rest) = tag.split_once(':')?;
    let minutes: u64 = min_str.trim().parse().ok()?;

    let (sec_str, frac_str) = match rest.split_once('.') {
        Some((s, f)) => (s, f),
        None => (rest, ""),
    };
    let seconds: u64 = sec_str.trim().parse().ok()?;

    let millis = if frac_str.is_empty() {
        0
    } else {
        let padded = format!("{:0<3}", &frac_str[..frac_str.len().min(3)]);
        padded.parse::<u64>().ok()?
    };

    Some(minutes * 60_000 + seconds * 1_000 + millis)
}
