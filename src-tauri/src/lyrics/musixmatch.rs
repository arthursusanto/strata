//! Musixmatch **richsync** provider — word-by-word (karaoke) lyrics, the same
//! data Spotify shows in-app (Spotify licenses lyrics from Musixmatch).
//!
//! Uses Musixmatch's mobile-app API host (`apic-appmobile.musixmatch.com`,
//! app id `mac-ios-v2.0`) with the `usertoken` scheme: fetch a token once from
//! `token.get`, cache it (in memory + OS keychain), and pass it on every call.
//! An API `401` ("renew") renews it. There's no public/free richsync API, so
//! this is inherently unofficial and may break — the caller always falls back
//! to lrclib, and a break must surface as an error, never as "no richsync".
//!
//! The desktop host this used until 2026-10 (`apic-desktop.musixmatch.com`,
//! app id `web-desktop-app-v1.0`) is retired: verified live 2026-10-25, its
//! `token.get` hands out an all-zero placeholder token and every endpoint
//! answers HTTP 404 with the hint "endpoint not found" — for any app id.
//!
//! The usertoken travels in the URL query, so every transport error is mapped
//! through `super::transport_error` before it can be formatted anywhere.
//!
//! Personal, single-user, local use only.

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Deserialize;

use super::choose::{self, Candidate};
use super::{LyricLine, LyricWord, Lyrics};
use crate::error::Error;
use crate::KEYRING_SERVICE;

const BASE: &str = "https://apic-appmobile.musixmatch.com/ws/1.1/";
const TIMEOUT: Duration = Duration::from_secs(10);
const APP_ID: &str = "mac-ios-v2.0";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const TOKEN_ACCOUNT: &str = "musixmatch-usertoken";

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        let mut builder = reqwest::Client::builder().cookie_store(true);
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
    (BASE.to_string(), TIMEOUT)
}

#[cfg(test)]
pub(super) fn test_endpoint() -> &'static Mutex<Option<(String, Duration)>> {
    static ENDPOINT: Mutex<Option<(String, Duration)>> = Mutex::new(None);
    &ENDPOINT
}

/// Put a token in the in-memory cache so tests never call `token.get`;
/// `None` empties it, so the next call must.
#[cfg(test)]
pub(super) fn seed_token(token: Option<&str>) {
    *token_cache().lock().unwrap() = token.map(str::to_string);
}

/// The token in use, so a live probe can check its output never holds it.
#[cfg(test)]
pub(super) fn current_token() -> Option<String> {
    token_cache().lock().unwrap().clone()
}

// --- Public entry -----------------------------------------------------------

/// Fetch word-by-word lyrics for a track. `Ok(None)` = Musixmatch answered and
/// has no richsync for it; `Err` = the lookup could not be completed (transport
/// failure, unusable reply, an HTTP error status, or a non-404 API status),
/// sanitized of the URL.
///
/// The matcher is fuzzy. It happily returns the CLEAN edit when the explicit
/// one is playing (verified live 2026-10-26: HUMBLE. and WAP — Musixmatch
/// files the two edits as separate tracks with separate transcriptions), or
/// another recording entirely (a 123 s "God's Plan" for the 199 s one). When
/// the matched track's explicit flag disagrees with the playing edit, or its
/// length is known and more than 5 s off, one `track.search` looks for the
/// right edit with word timings. Failing that the matcher's track stands, and
/// the caller scores the divergence (`Candidate::explicit`, the delta).
pub async fn fetch_richsync(
    track: &str,
    artist: &str,
    duration_ms: u64,
    explicit: bool,
) -> Result<Option<Candidate>, Error> {
    let our_s = (duration_ms as f64 / 1000.0).round() as i64;
    let q_dur = our_s.to_string();
    let matcher = call(
        "matcher.track.get",
        &[
            ("q_track", track),
            ("q_artist", artist),
            ("q_duration", &q_dur),
        ],
    )
    .await?;
    if !answered(&matcher)? {
        return Ok(None);
    }

    let mut t = matcher["message"]["body"]["track"].clone();
    let fits = |t: &serde_json::Value| {
        let edit_ok = t["explicit"].as_i64().is_none_or(|e| (e == 1) == explicit);
        edit_ok && length(t).is_none_or(|l| (l - our_s).abs() <= 5)
    };
    if !fits(&t) {
        if let Some(better) = search_edit(track, artist, our_s, explicit).await? {
            t = better;
        }
    }
    if t["has_richsync"].as_i64().unwrap_or(0) != 1 {
        return Ok(None);
    }
    let Some(ct) = t["commontrack_id"].as_i64() else {
        return Ok(None);
    };
    let found = richsync(COMMONTRACK, ct, our_s).await?;
    Ok(found.map(|c| Candidate {
        explicit: t["explicit"].as_i64().map(|e| e == 1),
        duration_delta_s: c.duration_delta_s.or(length(&t).map(|l| l - our_s)),
        ..c
    }))
}

/// The lookup as it was before versions existed (see `legacy.rs`): the
/// matcher's own track (no edit search, no edit flag), its richsync by
/// commontrack or else by track id, and the delta from the track's length.
pub(super) async fn legacy_richsync(
    track: &str,
    artist: &str,
    duration_ms: u64,
) -> Result<Option<Candidate>, Error> {
    let our_s = (duration_ms as f64 / 1000.0).round() as i64;
    let q_dur = our_s.to_string();
    let matcher = call(
        "matcher.track.get",
        &[
            ("q_track", track),
            ("q_artist", artist),
            ("q_duration", &q_dur),
        ],
    )
    .await?;
    if !answered(&matcher)? {
        return Ok(None);
    }
    let t = &matcher["message"]["body"]["track"];
    if t["has_richsync"].as_i64().unwrap_or(0) != 1 {
        return Ok(None);
    }
    let found = match (t["commontrack_id"].as_i64(), t["track_id"].as_i64()) {
        (Some(ct), _) => richsync(COMMONTRACK, ct, our_s).await?,
        (None, Some(id)) => richsync(TRACK, id, our_s).await?,
        (None, None) => return Ok(None),
    };
    Ok(found.map(|c| Candidate {
        duration_delta_s: length(t).map(|l| l - our_s),
        ..c
    }))
}

/// A remembered version by its id (`"<commontrack_id>:<richsync_id>"`, or
/// `"t<track_id>:<richsync_id>"` for one found by track id): the richsync as
/// it is now. The caller compares fingerprints, so a richsync re-issued with
/// the same timings still counts as the same.
pub async fn by_id(id: &str, duration_ms: u64) -> Result<Option<Candidate>, Error> {
    let lead = id.split(':').next().unwrap_or("");
    let (key, n) = match lead.strip_prefix('t') {
        Some(track_id) => (TRACK, track_id),
        None => (COMMONTRACK, lead),
    };
    let Ok(n) = n.parse::<i64>() else {
        return Ok(None);
    };
    richsync(key, n, (duration_ms as f64 / 1000.0).round() as i64).await
}

/// Musixmatch reports 0 for many tracks' length (verified live: HUMBLE.) —
/// that's "unknown", not "zero seconds"; only trust positive lengths.
fn length(t: &serde_json::Value) -> Option<i64> {
    t["track_length"].as_i64().filter(|l| *l > 0)
}

/// A title without its edition suffix ("WAP (feat. …)", "Hotel California -
/// 2013 Remaster"), for searching, and its comparable form.
fn title_stem(title: &str) -> &str {
    let cut = [" (", " - ", " [", " feat. "]
        .iter()
        .filter_map(|sep| title.find(sep))
        .min()
        .unwrap_or(title.len());
    &title[..cut]
}

fn comparable(title: &str) -> String {
    title_stem(title)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// The track with word timings for the playing edit: same title stem, the
/// matching explicit flag, and a length within 3 s (an unknown length is
/// accepted only when no known one fits). `Ok(None)` = none listed.
async fn search_edit(
    track: &str,
    artist: &str,
    our_s: i64,
    explicit: bool,
) -> Result<Option<serde_json::Value>, Error> {
    let json = call(
        "track.search",
        &[
            ("q_track", title_stem(track)),
            ("q_artist", artist),
            ("f_has_richsync", "1"),
            ("s_track_rating", "desc"),
            ("page_size", "10"),
        ],
    )
    .await?;
    if !answered(&json)? {
        return Ok(None);
    }
    let want = comparable(track);
    let list = json["message"]["body"]["track_list"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let usable: Vec<serde_json::Value> = list
        .into_iter()
        .map(|item| item["track"].clone())
        .filter(|t| {
            comparable(t["track_name"].as_str().unwrap_or("")) == want
                && t["explicit"].as_i64().is_some_and(|e| (e == 1) == explicit)
                && length(t).is_none_or(|l| (l - our_s).abs() <= 3)
        })
        .collect();
    Ok(usable
        .iter()
        .find(|t| length(t).is_some())
        .or(usable.first())
        .cloned())
}

/// How `richsync` names the track: by commontrack (the norm), or by track id
/// (only the pre-version lookup fell back to it), with the version id prefix.
const COMMONTRACK: (&str, &str) = ("commontrack_id", "");
const TRACK: (&str, &str) = ("track_id", "t");

/// A track's richsync as a candidate, its duration delta from the length the
/// timings were made for (`richsync_length`, reported even where the track's
/// own length is 0). `Ok(None)` = no richsync (or restricted).
async fn richsync(key: (&str, &str), track: i64, our_s: i64) -> Result<Option<Candidate>, Error> {
    let n = track.to_string();
    let rs = call("track.richsync.get", &[(key.0, &n)]).await?;
    if !answered(&rs)? {
        return Ok(None);
    }
    let r = &rs["message"]["body"]["richsync"];
    let Some(body) = r["richsync_body"].as_str() else {
        return Ok(None);
    };
    let lines = parse_richsync(body)?;
    if lines.is_empty() {
        return Ok(None);
    }
    let id = format!("{}{n}:{}", key.1, r["richsync_id"].as_i64().unwrap_or(0));
    Ok(Some(Candidate {
        lyrics: Lyrics {
            synced: true,
            word_synced: true,
            version: choose::version("musixmatch", id, &lines, true),
            lines,
            source: "musixmatch".into(),
            partial: false,
            legacy: false,
        },
        duration_delta_s: r["richsync_length"]
            .as_i64()
            .filter(|l| *l > 0)
            .map(|l| l - our_s),
        exact: false,
        explicit: None,
    }))
}

/// Interpret the API status in a reply's JSON header: 200 = answered with a
/// body, 404 = answered "nothing matched", anything else (401 after renewal,
/// 402 usage cap, 5xx) = no answer for this track. Only HTTP-2xx replies get
/// here (`get_json`), so a 404 is a real miss, not a missing endpoint.
fn answered(json: &serde_json::Value) -> Result<bool, Error> {
    match status_code(json) {
        200 => Ok(true),
        404 => Ok(false),
        code => Err(Error::Other(format!("musixmatch: api status {code}{}", hint(json)))),
    }
}

// --- Richsync body parsing --------------------------------------------------

/// The richsync body is a JSON string: an array of line segments, each with a
/// start time `ts`, an end time `te`, and words `l` (text `c` at offset `o`
/// seconds from `ts`; the spaces between words are entries of their own).
fn parse_richsync(body: &str) -> Result<Vec<LyricLine>, Error> {
    #[derive(Deserialize)]
    struct Seg {
        ts: f64,
        #[serde(default)]
        te: Option<f64>,
        l: Vec<Word>,
        x: String,
    }
    #[derive(Deserialize)]
    struct Word {
        c: String,
        o: f64,
    }

    let segs: Vec<Seg> = serde_json::from_str(body)?;
    let mut lines = Vec::with_capacity(segs.len());
    for s in segs {
        let words: Vec<LyricWord> = s
            .l
            .into_iter()
            .map(|w| LyricWord {
                time_ms: to_ms(s.ts + w.o),
                text: w.c,
            })
            .collect();
        lines.push(LyricLine {
            time_ms: Some(to_ms(s.ts)),
            text: s.x,
            words: if words.is_empty() { None } else { Some(words) },
            end_ms: s.te.map(to_ms),
        });
    }
    Ok(lines)
}

fn to_ms(seconds: f64) -> u64 {
    (seconds.max(0.0) * 1000.0).round() as u64
}

// --- Request plumbing (usertoken scheme) ------------------------------------

pub(super) async fn call(
    endpoint: &str,
    params: &[(&str, &str)],
) -> Result<serde_json::Value, Error> {
    let json = call_once(endpoint, params).await?;
    // 401 => token expired/rotated; renew once and retry. Except "captcha":
    // that is rate limiting — the token is fine, and a `token.get` now would
    // only be refused too (and extend the limit).
    let json = if status_code(&json) == 401 && json["message"]["header"]["hint"] != "captcha" {
        clear_token();
        call_once(endpoint, params).await?
    } else {
        json
    };
    #[cfg(test)]
    super::audit::record(endpoint, params, 200, &json.to_string());
    Ok(json)
}

async fn call_once(endpoint: &str, params: &[(&str, &str)]) -> Result<serde_json::Value, Error> {
    let token = user_token().await?;
    let (base, timeout) = self::endpoint();
    let mut url = url::Url::parse(&format!("{base}{endpoint}")).expect("valid base url");
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("format", "json");
        qp.append_pair("app_id", APP_ID);
        qp.append_pair("usertoken", &token);
        for (k, v) in params {
            qp.append_pair(k, v);
        }
    }
    get_json(url.as_str(), timeout).await
}

/// GET a JSON reply. The URL carries the usertoken, so reqwest errors (whose
/// text keeps the URL) are mapped to URL-free ones here and nowhere later.
///
/// Musixmatch answers a lookup with HTTP 200 and reports the outcome in the
/// JSON header (a miss is an API 404). An HTTP error status means the request
/// itself failed: a retired endpoint answers HTTP 404 with an API 404 and the
/// hint "endpoint not found", which must not read as "no lyrics for this
/// track". The one exception is an API 401, passed on so `call` can renew the
/// token whatever HTTP status carried it.
async fn get_json(url: &str, timeout: Duration) -> Result<serde_json::Value, Error> {
    let resp = http()
        .get(url)
        .header(reqwest::header::USER_AGENT, UA)
        .header(reqwest::header::COOKIE, "mxm_bab=AB")
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| super::transport_error("musixmatch", &e))?;
    let status = resp.status().as_u16();
    let body = resp
        .text()
        .await
        .map_err(|e| super::transport_error("musixmatch", &e))?;
    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|e| Error::Other(format!("musixmatch: http {status} with bad json: {e}")))?;
    if !(200..300).contains(&status) && status_code(&json) != 401 {
        return Err(Error::Other(format!("musixmatch: http {status}{}", hint(&json))));
    }
    Ok(json)
}

fn status_code(json: &serde_json::Value) -> i64 {
    json["message"]["header"]["status_code"].as_i64().unwrap_or(0)
}

/// The API's reason code ("renew", "captcha", "endpoint not found") as a
/// suffix for error messages. Only short codes of lowercase letters and spaces
/// pass, so a reply can never carry the usertoken (54 hex characters) along.
fn hint(json: &serde_json::Value) -> String {
    match json["message"]["header"]["hint"].as_str() {
        Some(h)
            if !h.is_empty()
                && h.len() <= 40
                && h.chars().all(|c| c.is_ascii_lowercase() || c == ' ') =>
        {
            format!(" ({h})")
        }
        _ => String::new(),
    }
}

// --- Usertoken (cached in memory + keychain) --------------------------------

fn token_cache() -> &'static Mutex<Option<String>> {
    static TOKEN: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    TOKEN.get_or_init(|| Mutex::new(None))
}

fn keyring_entry() -> Option<keyring::Entry> {
    if cfg!(test) {
        return None; // tests never touch the real credential store
    }
    keyring::Entry::new(KEYRING_SERVICE, TOKEN_ACCOUNT).ok()
}

fn cached_token() -> Option<String> {
    if let Some(t) = token_cache().lock().unwrap().clone() {
        return Some(t);
    }
    let stored = keyring_entry()?.get_password().ok().filter(|t| !t.is_empty())?;
    *token_cache().lock().unwrap() = Some(stored.clone());
    Some(stored)
}

fn store_token(token: &str) {
    *token_cache().lock().unwrap() = Some(token.to_string());
    if let Some(entry) = keyring_entry() {
        let _ = entry.set_password(token);
    }
}

fn clear_token() {
    *token_cache().lock().unwrap() = None;
    if let Some(entry) = keyring_entry() {
        let _ = entry.delete_credential();
    }
}

async fn user_token() -> Result<String, Error> {
    if let Some(t) = cached_token() {
        return Ok(t);
    }
    let token = fetch_token().await?;
    store_token(&token);
    Ok(token)
}

/// Obtain a fresh usertoken. The first `token.get` can just set a cookie and
/// return a placeholder; a second call then yields the real token. A refusing
/// host answers with a placeholder every time: "UpgradeOnlyUrlEncoded", or
/// all zeros (what the retired desktop host returns) — never store those.
/// An API error (401 "captcha" when asked too often) ends it at once.
async fn fetch_token() -> Result<String, Error> {
    let (base, timeout) = endpoint();
    let url = format!("{base}token.get?app_id={APP_ID}&format=json");
    for _ in 0..2 {
        let json = get_json(&url, timeout).await?;
        let code = status_code(&json);
        if code != 200 {
            return Err(Error::Other(format!(
                "musixmatch: token.get api status {code}{}",
                hint(&json)
            )));
        }
        if let Some(t) = json["message"]["body"]["user_token"].as_str() {
            if !t.is_empty() && t != "UpgradeOnlyUrlEncoded" && !t.bytes().all(|b| b == b'0') {
                return Ok(t.to_string());
            }
        }
    }
    Err(Error::Other("musixmatch: could not obtain a usertoken".into()))
}

#[cfg(test)]
mod tests {
    // The shape verified live (2026-10-25): spaces are timed entries of
    // their own, and `te` ends the line.
    #[test]
    fn richsync_body_keeps_spaces_and_the_line_end() {
        let body = r#"[{"ts":27.309,"te":28.12,"l":[{"c":"I've","o":0},{"c":" ","o":0.278},
            {"c":"been","o":0.333}],"x":"I've been"},{"ts":30.0,"l":[{"c":"Yeah","o":0}],"x":"Yeah"}]"#;
        let lines = super::parse_richsync(body).unwrap();
        assert_eq!(lines[0].time_ms, Some(27_309));
        assert_eq!(lines[0].end_ms, Some(28_120));
        let words = lines[0].words.as_ref().unwrap();
        let timed: Vec<(&str, u64)> = words.iter().map(|w| (w.text.as_str(), w.time_ms)).collect();
        assert_eq!(timed, [("I've", 27_309), (" ", 27_587), ("been", 27_642)]);
        assert_eq!(lines[1].end_ms, None, "te is optional");
    }

    /// Tracks Musixmatch has word timings for (verified live 2026-10-25),
    /// with the edit Spotify plays them as.
    const KNOWN: [(&str, &str, u64, bool); 3] = [
        ("Blinding Lights", "The Weeknd", 200_040, false),
        ("Mr. Brightside", "The Killers", 222_973, false),
        ("Rap God", "Eminem", 363_520, true),
    ];

    // Live canary for the unofficial provider — run explicitly:
    //   cargo test --lib richsync_smoke -- --ignored --nocapture
    // Starts from `token.get` like a fresh install (tests never touch the
    // keychain) and FAILS unless every known track comes back word-synced,
    // naming the step that broke. Prints lyrics metadata only — never the
    // usertoken or a request URL. With RICHSYNC_DUMP=<file> it also writes
    // what the frontend would receive, for refreshing smoke fixtures.
    // Space runs out: Musixmatch rate-limits `token.get` (verified: a second
    // call seconds after the first answers 401 "captcha", and back-to-back
    // runs got refused for a few minutes) — that failure is the limit, not a
    // break.
    #[tokio::test]
    #[ignore]
    async fn richsync_smoke() {
        super::seed_token(None);
        let mut failed = Vec::new();
        let mut dump = Vec::new();
        for (track, artist, ms, explicit) in KNOWN {
            let problem = match super::fetch_richsync(track, artist, ms, explicit).await {
                Ok(Some(c)) => {
                    let l = &c.lyrics;
                    let words = l.lines.iter().filter_map(|x| x.words.as_ref()).map(Vec::len);
                    println!(
                        "OK   {track} — {artist}: {} lines, {} timed words, duration delta {:?}, \
                         explicit {:?}, version {}:{}",
                        l.lines.len(),
                        words.sum::<usize>(),
                        c.duration_delta_s,
                        c.explicit,
                        l.version.id,
                        l.version.fingerprint,
                    );
                    for line in l.lines.iter().take(2) {
                        let ws = line.words.as_deref().unwrap_or_default();
                        let timed: Vec<String> =
                            ws.iter().take(5).map(|w| format!("{}@{}", w.text.trim(), w.time_ms)).collect();
                        println!("       [{:?}] {:?} -> {}", line.time_ms, line.text, timed.join(" "));
                    }
                    dump.push(serde_json::json!({
                        "track": track, "artist": artist, "duration_ms": ms, "lyrics": l,
                    }));
                    None
                }
                // Say which step came back empty.
                Ok(None) => Some(
                    match super::call("matcher.track.get", &[("q_track", track), ("q_artist", artist)])
                        .await
                    {
                        Ok(j) => format!(
                            "answered without richsync (matcher: api status {}, has_richsync={})",
                            super::status_code(&j),
                            j["message"]["body"]["track"]["has_richsync"]
                        ),
                        Err(e) => format!("answered without richsync, then {e}"),
                    },
                ),
                Err(e) => Some(e.to_string()),
            };
            if let Some(p) = problem {
                println!("FAIL {track} — {artist}: {p}");
                failed.push(format!("{track}: {p}"));
            }
        }
        if let Ok(path) = std::env::var("RICHSYNC_DUMP") {
            std::fs::write(&path, serde_json::to_string_pretty(&dump).unwrap()).unwrap();
            println!("wrote {} tracks to {path}", dump.len());
        }
        assert!(failed.is_empty(), "Musixmatch richsync is broken: {failed:#?}");
    }
}
