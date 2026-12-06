//! Unofficial: a break must surface as an error, never as "no richsync".
//!
//! The desktop host (`apic-desktop.musixmatch.com`, app id
//! `web-desktop-app-v1.0`) is retired: verified live 2026-10-25, its
//! `token.get` hands out an all-zero placeholder token and every endpoint
//! answers HTTP 404 with the hint "endpoint not found", for any app id.
//!
//! The usertoken travels in the URL query, so every transport error is mapped
//! through `super::transport_error` before it can be formatted anywhere.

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

#[cfg(test)]
pub(super) fn seed_token(token: Option<&str>) {
    *token_cache().lock().unwrap() = token.map(str::to_string);
}

#[cfg(test)]
pub(super) fn current_token() -> Option<String> {
    token_cache().lock().unwrap().clone()
}

/// The matcher is fuzzy. It happily returns the CLEAN edit when the explicit
/// one is playing (verified live 2026-10-26: HUMBLE. and WAP; Musixmatch
/// files the two edits as separate tracks with separate transcriptions), or
/// another recording entirely (a 123 s "God's Plan" for the 199 s one).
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

const COMMONTRACK: (&str, &str) = ("commontrack_id", "");
const TRACK: (&str, &str) = ("track_id", "t");

/// `richsync_length` is reported even where the track's own length is 0.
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

/// The URL carries the usertoken, so reqwest errors (whose text keeps the
/// URL) are mapped to URL-free ones here and nowhere later.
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

/// Only short codes of lowercase letters and spaces pass, so a reply can
/// never carry the usertoken (54 hex characters) along.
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

fn token_cache() -> &'static Mutex<Option<String>> {
    static TOKEN: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    TOKEN.get_or_init(|| Mutex::new(None))
}

fn keyring_entry() -> Option<keyring::Entry> {
    if cfg!(test) {
        return None;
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

/// The first `token.get` can just set a cookie and return a placeholder; a
/// second call then yields the real token. A refusing host answers with a
/// placeholder every time: "UpgradeOnlyUrlEncoded", or all zeros (what the
/// retired desktop host returns). Never store those. An API error (401
/// "captcha" when asked too often) ends it at once.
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

    // Musixmatch rate-limits `token.get` (verified: a second call seconds after
    // the first answers 401 "captcha", and back-to-back runs got refused for a
    // few minutes): that failure is the limit, not a break.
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
