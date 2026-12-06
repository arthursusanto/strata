//! Lyrics providers.
//!
//! Provider chain, best-granularity-first:
//!   1. Musixmatch richsync  → **word-by-word** timing (see `musixmatch.rs`)
//!   2. lrclib               → line-level (or plain) — the reliable fallback
//!
//! Every candidate is ranked by `choose::rank` (text consistency with the
//! playing edit, granularity, sync quality, deterministic ties) and carries a
//! stable `Version`, so the frontend can remember the one it showed and ask
//! for it again (`Remembered`): a per-track timing calibration stays correct
//! from listen to listen only if the timings it was made for come back.
//!
//! Musixmatch is best-effort: a failure there never blocks lrclib. Failures are
//! not "no lyrics", though: when a provider fails and nothing was found, the
//! lookup reports an error and caches nothing; a result found while a provider
//! was failing is cached only briefly, so a retry can upgrade it.
//!
//! Provider errors are sanitized at the request boundary (`transport_error`):
//! reqwest's error text keeps the request URL, and the Musixmatch URL carries
//! the usertoken, so a raw transport error must never reach a log or the
//! frontend.

#[cfg(test)]
mod audit;
mod choose;
mod legacy;
mod lrclib;
mod musixmatch;

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::Error;
use choose::{granularity, text_ok, Candidate};

#[derive(Serialize, Clone, Debug)]
pub struct Lyrics {
    /// True when we have per-line timestamps (line-level karaoke highlight).
    pub synced: bool,
    /// True when at least one line carries per-word timestamps, enabling
    /// word-by-word highlighting. Implies `synced`.
    pub word_synced: bool,
    pub lines: Vec<LyricLine>,
    pub source: String,
    /// True when this was found while another provider was failing (e.g.
    /// line timings from lrclib during a Musixmatch outage): a later lookup
    /// may find better, so callers cache it only briefly. Set by `fetch`.
    pub partial: bool,
    /// Which record this is: remembered by the frontend and passed back.
    pub version: Version,
    /// The answer to a `Memory::Legacy` lookup is the version the old
    /// pipeline shows: the offset from before versions existed belongs to
    /// it. False for anything else (a stand-in, or the best available when
    /// the old pipeline has nothing timed). Set by `fetch`.
    pub legacy: bool,
}

/// A lyrics version: the provider, that provider's record id (LRCLIB record
/// id; Musixmatch `"<commontrack_id>:<richsync_id>"`), and a fingerprint of
/// the timings (16 hex characters, stable across restarts and releases as
/// long as the parsers are). The fingerprint is the identity a timing offset
/// is tied to: LRCLIB holds byte-identical copies of one timing under many
/// ids, and any of them takes the same offset.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub provider: String,
    pub id: String,
    pub fingerprint: String,
}

/// The version the frontend showed last time, passed back on a lookup.
/// `pinned` = the user calibrated its timing or picked it by hand: return it
/// whenever it still exists. Unpinned, it is kept unless something strictly
/// finer (line → word) that passes the text checks shows up, or it fails the
/// text checks itself.
#[derive(Deserialize, Clone, Debug)]
pub struct Remembered {
    pub version: Version,
    pub pinned: bool,
}

/// What the frontend remembers for the track, passed back on a lookup:
/// `{ version, pinned }`, or `{ legacy: true }` — only a timing offset from
/// before versions existed, calibrated against what the old pipeline showed
/// (`legacy.rs`). That pick comes back marked `legacy`, so the frontend binds
/// the offset to it.
#[derive(Deserialize, Clone, Debug)]
#[serde(untagged)]
pub enum Memory {
    Version(Remembered),
    Legacy { legacy: bool },
}

/// One entry of the version picker: a distinct timing (copies collapse).
#[derive(Serialize, Clone, Debug)]
pub struct VersionInfo {
    pub version: Version,
    /// "word" | "line" | "plain".
    pub granularity: &'static str,
    /// Seconds, the record's recording length minus the track's, when known.
    pub duration_delta_s: Option<i64>,
    pub lines: usize,
    /// The text passes the explicit/clean checks for the playing edit.
    pub text_ok: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct LyricLine {
    /// Milliseconds from the start of the track; `None` for unsynced lyrics.
    pub time_ms: Option<u64>,
    pub text: String,
    /// Per-word timings when available; `None` = line-level only.
    pub words: Option<Vec<LyricWord>>,
    /// When the line's last word ends (ms from track start), so the sweep
    /// crosses that word in its real time; `None` = the source doesn't say.
    pub end_ms: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LyricWord {
    pub time_ms: u64,
    /// Word text including trailing whitespace, so concatenation rebuilds the
    /// line exactly.
    pub text: String,
}

/// Small result cache. The frontend caches per track too, so this mostly
/// covers app restarts within a session's working set and rapid A→B→A track
/// flips that would otherwise hit the providers twice.
///
/// Complete answers live until eviction. Not-found answers and results found
/// while a provider was failing carry an expiry, so an outage cannot pin a
/// track to "no lyrics" (or to a lesser granularity) for the whole session.
struct Entry {
    lyrics: Option<Lyrics>,
    expires: Option<Instant>,
}

fn cache() -> &'static Mutex<HashMap<String, Entry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

const CACHE_CAP: usize = 64;
const NEGATIVE_TTL: Duration = Duration::from_secs(10 * 60);

/// `Some(hit)` when the key has a live entry; an expired entry is dropped.
fn cached(key: &str) -> Option<Option<Lyrics>> {
    let mut cache = cache().lock().unwrap();
    if cache
        .get(key)
        .is_some_and(|e| e.expires.is_some_and(|t| t <= Instant::now()))
    {
        cache.remove(key);
    }
    cache.get(key).map(|e| e.lyrics.clone())
}

fn put(key: String, lyrics: Option<Lyrics>, expires: Option<Instant>) {
    let mut cache = cache().lock().unwrap();
    if cache.len() >= CACHE_CAP {
        cache.clear(); // crude but sufficient at this size
    }
    cache.insert(key, Entry { lyrics, expires });
}

/// Map a transport error to one that carries no URL. reqwest keeps the request
/// URL in both `Display` and `Debug` output, and Musixmatch's URL query holds
/// the usertoken, so only the failure's kind survives.
fn transport_error(provider: &str, e: &reqwest::Error) -> Error {
    let kind = if e.is_timeout() {
        "timed out"
    } else if e.is_connect() {
        "connection failed"
    } else if e.is_body() || e.is_decode() {
        "unreadable response"
    } else {
        "request failed"
    };
    Error::Other(format!("{provider}: {kind}"))
}

/// Provider diagnostics. Only sanitized errors may be formatted into `msg`.
fn warn(msg: String) {
    #[cfg(test)]
    tests::LOG.lock().unwrap().push(msg.clone());
    eprintln!("[lyrics] {msg}");
}

/// The playing track, as the providers are asked about it.
pub struct Query<'a> {
    pub track: &'a str,
    /// Primary artist only: lyric databases index by main artist.
    pub artist: &'a str,
    pub album: &'a str,
    pub duration_ms: u64,
    pub explicit: bool,
}

/// What the providers have for a track. `exhaustive` asks everything (the
/// version picker); otherwise lrclib is skipped when Musixmatch's word
/// timings are confirmed for the playing edit, and lrclib's search pass
/// when its exact record already is good. The flag says lrclib failed.
async fn gather(q: &Query<'_>, exhaustive: bool, failures: &mut Vec<String>) -> (Vec<Candidate>, bool) {
    let sound = |c: &Candidate| {
        choose::text_confirmed(c, q.explicit) && choose::timing_penalty(&c.lyrics, q.duration_ms) == 0
    };
    // Word-level (Musixmatch). Best-effort — never blocks lrclib.
    let mm = match musixmatch::fetch_richsync(q.track, q.artist, q.duration_ms, q.explicit).await {
        Ok(v) => v,
        Err(e) => {
            warn(format!("musixmatch richsync unavailable: {e}"));
            failures.push(e.to_string());
            None
        }
    };
    // Fast path: word-synced, recorded for a cut of this length, and the
    // text CONFIRMED for the playing edit. Mildly-explicit tracks whose
    // words aren't on the profanity list fall through to ranking, where
    // Musixmatch still wins on granularity unless an lrclib candidate shows
    // it was the clean take all along.
    let trustworthy = mm
        .as_ref()
        .is_some_and(|c| c.duration_delta_s.is_none_or(|d| d.abs() <= 4) && sound(c));
    if trustworthy && !exhaustive {
        return (mm.into_iter().collect(), false);
    }
    let fetched = lrclib::fetch_candidates(q.track, q.artist, q.album, q.duration_ms, usize::MAX, |found| {
        exhaustive || !found.iter().any(|c| c.lyrics.synced && sound(c))
    })
    .await;
    let lrclib_failed = fetched.failure.is_some();
    if let Some(e) = fetched.failure {
        warn(format!("lrclib lookup incomplete: {e}"));
        failures.push(e.to_string());
    }
    (mm.into_iter().chain(fetched.candidates).collect(), lrclib_failed)
}

/// The remembered record, fetched by its id; `None` when it is gone or its
/// timings changed (then it no longer is the version the user saw).
async fn remembered_by_id(r: &Remembered, duration_ms: u64, failures: &mut Vec<String>) -> Option<Candidate> {
    let found = match r.version.provider.as_str() {
        "lrclib" => lrclib::by_id(&r.version.id, duration_ms).await,
        "musixmatch" => musixmatch::by_id(&r.version.id, duration_ms).await,
        _ => Ok(None),
    };
    match found {
        Ok(found) => found.filter(|c| c.lyrics.version.fingerprint == r.version.fingerprint),
        Err(e) => {
            warn(format!("remembered lyrics unavailable: {e}"));
            failures.push(e.to_string());
            None
        }
    }
}

/// The remembered version among the ranked candidates: the same timings
/// first (any copy of them keeps an offset valid), else the provider's same
/// record, which may have been re-timed since.
fn find_version<'a>(ranked: &'a [(i32, Candidate)], v: &Version) -> Option<&'a Candidate> {
    let cands = || ranked.iter().map(|(_, c)| c);
    cands()
        .find(|c| c.lyrics.version.fingerprint == v.fingerprint)
        .or_else(|| cands().find(|c| c.lyrics.version.provider == v.provider && c.lyrics.version.id == v.id))
}

/// Cache and return a lookup's answer. `partial` when a provider failed
/// along the way: cached for `NEGATIVE_TTL` only, like a miss.
fn finish(key: String, result: Option<Lyrics>, failures: &[String]) -> Option<Lyrics> {
    let partial = !failures.is_empty();
    let result = result.map(|ly| Lyrics { partial, ..ly });
    let expires = (result.is_none() || partial).then(|| Instant::now() + NEGATIVE_TTL);
    put(key, result.clone(), expires);
    result
}

/// Look up the best available lyrics for a track, honoring what the frontend
/// remembered (see `Remembered` and `Memory` for the policy).
///
/// `Ok(Some)` = found (`partial` when a provider failed along the way, cached
/// for `NEGATIVE_TTL` only). `Ok(None)` = nothing matched and lrclib (the
/// fallback that answers for every track) said so (cached for `NEGATIVE_TTL`).
/// `Err` = nothing found AND lrclib failed — transient as far as we can tell,
/// so nothing is cached and the caller may retry; the message names the
/// failures without URLs or credentials.
///
/// An outage never replaces the remembered version with a lesser fallback
/// silently: whatever stands in for it comes back `partial`, and the
/// frontend only re-remembers complete answers.
pub async fn fetch(q: &Query<'_>, memory: Option<&Memory>) -> Result<Option<Lyrics>, Error> {
    let (remembered, legacy) = match memory {
        Some(Memory::Version(r)) => (Some(r), false),
        Some(Memory::Legacy { legacy }) => (None, *legacy),
        None => (None, false),
    };
    let mut key = format!(
        "{}\u{1}{}\u{1}{}\u{1}{}\u{1}{}",
        q.track, q.artist, q.album, q.duration_ms, q.explicit
    );
    if let Some(r) = remembered {
        let v = &r.version;
        key += &format!("\u{1}{}:{}:{}:{}", v.provider, v.id, v.fingerprint, r.pinned);
    }
    if legacy {
        key += "\u{1}legacy";
    }
    if let Some(hit) = cached(&key) {
        return Ok(hit);
    }
    let mut failures: Vec<String> = Vec::new();

    // An offset from before versions existed belongs to the old pipeline's
    // pick: that comes back, marked, and the frontend binds the offset to it.
    // When the old pipeline has nothing timed (nothing at all, or unsynced
    // text no offset was ever made on), the best available comes back
    // unmarked and the offset goes. When a provider failed, its pick is
    // unknown: the failures carry over, so whatever comes back is a partial
    // stand-in and the offset waits.
    if legacy {
        let old = legacy::pick(q, &mut failures).await;
        if let Some(ly) = old.filter(|ly| ly.synced && failures.is_empty()) {
            return Ok(finish(key, Some(Lyrics { legacy: true, ..ly }), &failures));
        }
    }

    // The remembered record decides alone when nothing may replace it
    // (pinned) or nothing finer than it exists (Musixmatch = word timings)
    // — one request instead of the whole chain. `looked_up` keeps the answer
    // so it is never asked twice.
    let mut looked_up: Option<Option<Candidate>> = None;
    if let Some(r) = remembered.filter(|r| r.pinned || r.version.provider == "musixmatch") {
        let found = remembered_by_id(r, q.duration_ms, &mut failures).await;
        if let Some(c) = found.as_ref().filter(|c| r.pinned || text_ok(c, q.explicit)) {
            return Ok(finish(key, Some(c.lyrics.clone()), &failures));
        }
        looked_up = Some(found);
    }

    // A pinned version that didn't come back by id may live on under another
    // id (LRCLIB copies): ask everything, so the same timings are found.
    let exhaustive = remembered.is_some_and(|r| r.pinned);
    let (candidates, lrclib_failed) = gather(q, exhaustive, &mut failures).await;
    let ranked = choose::rank(candidates, q.explicit, q.duration_ms);
    let best = ranked.first().map(|(_, c)| c.clone());
    let pick = match remembered {
        None => best,
        Some(r) => {
            let kept = match find_version(&ranked, &r.version) {
                Some(c) => Some(c.clone()),
                None => match looked_up {
                    Some(found) => found,
                    None => remembered_by_id(r, q.duration_ms, &mut failures).await,
                },
            };
            match kept {
                None => best, // gone (or unreachable): the best available
                Some(k) if r.pinned => Some(k),
                Some(k) => {
                    let finer = best.as_ref().is_some_and(|b| {
                        granularity(&b.lyrics) > granularity(&k.lyrics) && text_ok(b, q.explicit)
                    });
                    if finer || !text_ok(&k, q.explicit) {
                        best
                    } else {
                        Some(k)
                    }
                }
            }
        }
    };

    // Nothing found while a provider failed is an outage, not "no lyrics"
    // (which the frontend caches) — always when LRCLIB's lookup failed, and
    // when anything failed for a track remembered to have lyrics (a version,
    // or an offset made on some).
    if pick.is_none() && (lrclib_failed || ((remembered.is_some() || legacy) && !failures.is_empty())) {
        return Err(Error::Other(format!(
            "lyrics unavailable: {}",
            failures.join("; ")
        )));
    }
    Ok(finish(key, pick.map(|c| c.lyrics), &failures))
}

/// Every distinct version the providers have for a track, best first (the
/// version picker). Asks every provider fully; not cached.
pub async fn versions(q: &Query<'_>) -> Result<Vec<VersionInfo>, Error> {
    let mut failures = Vec::new();
    let (candidates, lrclib_failed) = gather(q, true, &mut failures).await;
    if candidates.is_empty() && lrclib_failed {
        return Err(Error::Other(format!(
            "lyrics unavailable: {}",
            failures.join("; ")
        )));
    }
    let mut out: Vec<VersionInfo> = Vec::new();
    for (_, c) in choose::rank(candidates, q.explicit, q.duration_ms) {
        if out.iter().any(|v| v.version.fingerprint == c.lyrics.version.fingerprint) {
            continue; // a copy of a timing already listed
        }
        out.push(VersionInfo {
            granularity: ["plain", "line", "word"][granularity(&c.lyrics) as usize],
            duration_delta_s: c.duration_delta_s,
            lines: c.lyrics.lines.len(),
            text_ok: text_ok(&c, q.explicit),
            version: c.lyrics.version,
        });
    }
    out.truncate(8);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::{lrclib, musixmatch, Error, Lyrics, Query};

    /// A lookup with nothing remembered.
    async fn fetch(
        track: &str,
        artist: &str,
        album: &str,
        duration_ms: u64,
        explicit: bool,
    ) -> Result<Option<Lyrics>, Error> {
        let q = Query { track, artist, album, duration_ms, explicit };
        super::fetch(&q, None).await
    }

    /// Everything `warn` printed, so tests can assert on the log itself.
    pub(super) static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

    /// The endpoints, token cache, result cache and log are process-wide, so
    /// the offline tests run one at a time.
    pub(super) static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    const SENTINEL: &str = "synthetic-usertoken-SENTINEL";
    const TEST_TIMEOUT: Duration = Duration::from_millis(300);

    pub(super) enum Reply {
        /// Accept the request and never answer (client-side timeout).
        Hang,
        Http(u16, String),
    }

    /// Minimal HTTP/1.1 server on loopback: `handler` receives each request
    /// target (path + query) and picks the reply. Returns `http://host:port`.
    pub(super) async fn serve(handler: impl Fn(&str) -> Reply + Send + Sync + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            loop {
                let (mut sock, _) = listener.accept().await.unwrap();
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    let mut chunk = [0u8; 1024];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut chunk).await {
                            Ok(n) if n > 0 => head.extend_from_slice(&chunk[..n]),
                            _ => return,
                        }
                    }
                    let head = String::from_utf8_lossy(&head);
                    let target = head.split_whitespace().nth(1).unwrap_or("");
                    match handler(target) {
                        Reply::Hang => std::future::pending::<()>().await,
                        Reply::Http(status, body) => {
                            let _ = sock
                                .write_all(
                                    format!(
                                        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\
                                         Connection: close\r\n\r\n{body}",
                                        body.len()
                                    )
                                    .as_bytes(),
                                )
                                .await;
                        }
                    }
                });
            }
        });
        base
    }

    /// A Musixmatch-shaped reply: HTTP 200 with the API status in the header.
    fn mm_reply(status: i64, body: serde_json::Value) -> Reply {
        Reply::Http(
            200,
            json!({"message": {"header": {"status_code": status}, "body": body}}).to_string(),
        )
    }

    /// A healthy Musixmatch: the matcher finds a richsync track of 200 s, and
    /// the richsync body carries two timed words.
    fn mm_ok(target: &str) -> Reply {
        if target.starts_with("/matcher.track.get") {
            mm_reply(
                200,
                json!({"track": {"has_richsync": 1, "commontrack_id": 7, "track_length": 200}}),
            )
        } else {
            let body = json!([{"ts": 1.0, "x": "Hello world",
                "l": [{"c": "Hello ", "o": 0.0}, {"c": "world", "o": 0.5}]}]);
            mm_reply(200, json!({"richsync": {"richsync_body": body.to_string()}}))
        }
    }

    fn lrclib_synced_item() -> String {
        json!({"syncedLyrics": "[00:01.00] Hello world\n[00:02.00] Hello again",
            "plainLyrics": "Hello world\nHello again", "duration": 200.0})
        .to_string()
    }

    pub(super) fn point(mm_base: &str, lrclib_base: &str) {
        *musixmatch::test_endpoint().lock().unwrap() =
            Some((format!("{mm_base}/"), TEST_TIMEOUT));
        *lrclib::test_endpoint().lock().unwrap() = Some((lrclib_base.to_string(), TEST_TIMEOUT));
    }

    pub(super) fn reset() {
        super::cache().lock().unwrap().clear();
        LOG.lock().unwrap().clear();
        musixmatch::seed_token(Some(SENTINEL));
    }

    /// Make every TTL-bearing cache entry due now.
    fn expire_all() {
        for entry in super::cache().lock().unwrap().values_mut() {
            entry.expires = entry.expires.map(|_| Instant::now());
        }
    }

    fn assert_no_sentinel(err: &super::Error) {
        assert!(!err.to_string().contains(SENTINEL), "display: {err}");
        assert!(!format!("{err:?}").contains(SENTINEL), "debug: {err:?}");
    }

    // S01: the usertoken rides in the URL query; no failure may echo it.
    #[tokio::test]
    async fn musixmatch_failures_never_expose_the_usertoken() {
        let _serial = SERIAL.lock().await;
        reset();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let refused = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}", listener.local_addr().unwrap())
        };
        let hanging = serve({
            let seen = seen.clone();
            move |t| {
                seen.lock().unwrap().push(t.to_string());
                Reply::Hang
            }
        })
        .await;
        let garbage = serve({
            let seen = seen.clone();
            move |t| {
                seen.lock().unwrap().push(t.to_string());
                Reply::Http(200, "<html>not json</html>".into())
            }
        })
        .await;

        // Windows retries the SYN on loopback for ~1 s before reporting a
        // refusal, so that case gets a timeout comfortably above it.
        for (base, timeout, expected) in [
            (refused, Duration::from_secs(5), "musixmatch: connection failed"),
            (hanging, TEST_TIMEOUT, "musixmatch: timed out"),
            (garbage, TEST_TIMEOUT, "musixmatch: http 200 with bad json"),
        ] {
            *musixmatch::test_endpoint().lock().unwrap() = Some((format!("{base}/"), timeout));
            let err = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
                .await
                .expect_err("provider failure");
            assert_no_sentinel(&err);
            assert!(err.to_string().starts_with(expected), "{err}");
        }

        // The requests really carried the token: the assertions above prove
        // redaction, not absence.
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|t| t.contains(SENTINEL)));
    }

    // S01 for lrclib: its query carries track metadata, not credentials, but
    // the same boundary applies.
    #[tokio::test]
    async fn lrclib_failures_never_expose_query_data() {
        let _serial = SERIAL.lock().await;
        let hanging = serve(|_| Reply::Hang).await;
        *lrclib::test_endpoint().lock().unwrap() = Some((hanging, TEST_TIMEOUT));
        let fetched =
            lrclib::fetch_candidates("QUERY-SENTINEL", "Artist", "Album", 200_000, usize::MAX, |_| true)
                .await;
        let err = fetched.failure.expect("timeout reported");
        assert!(!err.to_string().contains("QUERY-SENTINEL"), "display: {err}");
        assert!(!format!("{err:?}").contains("QUERY-SENTINEL"), "debug: {err:?}");
        assert!(fetched.candidates.is_empty());
    }

    // B26: an outage is an error the caller may retry, not a cached "no lyrics".
    #[tokio::test]
    async fn transient_failure_is_reported_and_not_cached() {
        let _serial = SERIAL.lock().await;
        reset();
        let down = Arc::new(AtomicBool::new(true));
        let hits = Arc::new(AtomicUsize::new(0));
        let mm = serve({
            let (down, hits) = (down.clone(), hits.clone());
            move |t| {
                hits.fetch_add(1, Ordering::SeqCst);
                if down.load(Ordering::SeqCst) {
                    Reply::Hang
                } else {
                    mm_ok(t)
                }
            }
        })
        .await;
        let lr = serve({
            let (down, hits) = (down.clone(), hits.clone());
            move |_| {
                hits.fetch_add(1, Ordering::SeqCst);
                if down.load(Ordering::SeqCst) {
                    Reply::Http(500, "<html>down</html>".into())
                } else {
                    Reply::Http(200, lrclib_synced_item())
                }
            }
        })
        .await;
        point(&mm, &lr);

        let err = fetch("Song", "Artist", "Album", 200_000, false)
            .await
            .expect_err("both providers down");
        assert!(err.to_string().starts_with("lyrics unavailable: "), "{err}");
        assert_no_sentinel(&err);
        let log = LOG.lock().unwrap().clone();
        assert_eq!(log.len(), 2, "one line per failed provider: {log:?}");
        assert!(log.iter().all(|l| !l.contains(SENTINEL)), "{log:?}");

        down.store(false, Ordering::SeqCst);
        let before = hits.load(Ordering::SeqCst);
        let lyrics = fetch("Song", "Artist", "Album", 200_000, false)
            .await
            .unwrap()
            .expect("found once the providers recover");
        assert_eq!(lyrics.source, "musixmatch");
        assert!(lyrics.word_synced);
        assert!(hits.load(Ordering::SeqCst) > before, "nothing was cached");
    }

    // B26: authoritative not-found is cached, but only for a bounded time.
    #[tokio::test]
    async fn not_found_is_cached_with_a_bounded_ttl() {
        let _serial = SERIAL.lock().await;
        reset();
        let hits = Arc::new(AtomicUsize::new(0));
        let mm = serve({
            let hits = hits.clone();
            move |_| {
                hits.fetch_add(1, Ordering::SeqCst);
                mm_reply(404, json!({}))
            }
        })
        .await;
        let lr = serve({
            let hits = hits.clone();
            move |t| {
                hits.fetch_add(1, Ordering::SeqCst);
                if t.starts_with("/get") {
                    Reply::Http(404, r#"{"message":"not found"}"#.into())
                } else {
                    Reply::Http(200, "[]".into())
                }
            }
        })
        .await;
        point(&mm, &lr);

        let lookup = || fetch("Missing", "Artist", "Album", 200_000, false);
        assert!(lookup().await.unwrap().is_none());
        let once = hits.load(Ordering::SeqCst);
        assert_eq!(once, 3, "matcher, /get and /search each asked once");
        assert!(lookup().await.unwrap().is_none());
        assert_eq!(hits.load(Ordering::SeqCst), once, "served from cache");
        assert!(LOG.lock().unwrap().is_empty(), "not-found is not a failure");

        expire_all();
        assert!(lookup().await.unwrap().is_none());
        assert_eq!(hits.load(Ordering::SeqCst), 2 * once, "queried again after the TTL");
    }

    // B26: a result found while a provider was failing is served, but only
    // briefly, so a retry can upgrade it once the provider is back.
    #[tokio::test]
    async fn partial_failure_keeps_the_result_and_retries_after_ttl() {
        let _serial = SERIAL.lock().await;
        reset();
        let down = Arc::new(AtomicBool::new(true));
        let hits = Arc::new(AtomicUsize::new(0));
        let mm = serve({
            let (down, hits) = (down.clone(), hits.clone());
            move |t| {
                hits.fetch_add(1, Ordering::SeqCst);
                if down.load(Ordering::SeqCst) {
                    Reply::Http(503, "<html>down</html>".into())
                } else {
                    mm_ok(t)
                }
            }
        })
        .await;
        let lr = serve({
            let hits = hits.clone();
            move |_| {
                hits.fetch_add(1, Ordering::SeqCst);
                Reply::Http(200, lrclib_synced_item())
            }
        })
        .await;
        point(&mm, &lr);

        let lookup = || fetch("Song", "Artist", "Album", 200_000, false);
        let lyrics = lookup().await.unwrap().expect("lrclib still answers");
        assert_eq!(lyrics.source, "lrclib");
        assert!(lyrics.synced && !lyrics.word_synced);
        assert!(lyrics.partial, "the frontend must know to cache it briefly");
        let log = LOG.lock().unwrap().clone();
        assert_eq!(log.len(), 1, "{log:?}");
        assert!(log[0].contains("musixmatch"), "{log:?}");

        let once = hits.load(Ordering::SeqCst);
        assert_eq!(lookup().await.unwrap().unwrap().source, "lrclib");
        assert_eq!(hits.load(Ordering::SeqCst), once, "served from cache");

        down.store(false, Ordering::SeqCst);
        expire_all();
        let upgraded = lookup().await.unwrap().expect("found");
        assert_eq!(upgraded.source, "musixmatch");
        assert!(upgraded.word_synced && !upgraded.partial);
        assert!(hits.load(Ordering::SeqCst) > once);
    }

    // The 2026-10 break: Musixmatch retired its desktop API host, which now
    // answers every endpoint with HTTP 404 + API 404 "endpoint not found".
    // That is a provider failure — never a "no richsync for this track" that
    // gets cached as a complete line-synced answer.
    #[tokio::test]
    async fn retired_endpoint_is_a_failure_not_a_miss() {
        let _serial = SERIAL.lock().await;
        reset();
        let mm = serve(|_| {
            let body = json!({"message": {"header": {"status_code": 404,
                "hint": "endpoint not found"}}});
            Reply::Http(404, body.to_string())
        })
        .await;
        let lr = serve(|_| Reply::Http(200, lrclib_synced_item())).await;
        point(&mm, &lr);

        let err = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
            .await
            .expect_err("a missing endpoint is not an answer");
        assert_eq!(err.to_string(), "musixmatch: http 404 (endpoint not found)");

        let lyrics = fetch("Song", "Artist", "Album", 200_000, false)
            .await
            .unwrap()
            .expect("lrclib still answers");
        assert_eq!(lyrics.source, "lrclib");
        assert!(lyrics.partial);
        let entry_expires = super::cache().lock().unwrap().values().next().unwrap().expires;
        assert!(entry_expires.is_some(), "cached only briefly");
    }

    // A genuine miss stays a miss: HTTP 200 with an API 404 in the header.
    #[tokio::test]
    async fn api_404_on_http_200_is_a_miss() {
        let _serial = SERIAL.lock().await;
        reset();
        let mm = serve(|_| mm_reply(404, json!(""))).await;
        *musixmatch::test_endpoint().lock().unwrap() = Some((format!("{mm}/"), TEST_TIMEOUT));
        let found = musixmatch::fetch_richsync("Song", "Artist", 200_000, false).await.unwrap();
        assert!(found.is_none());
    }

    // A refusing token.get hands out a placeholder (all zeros on the retired
    // host): that is a failure, and the placeholder is never used.
    #[tokio::test]
    async fn placeholder_usertoken_is_refused() {
        let _serial = SERIAL.lock().await;
        reset();
        musixmatch::seed_token(None);
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let mm = serve({
            let seen = seen.clone();
            move |t| {
                seen.lock().unwrap().push(t.to_string());
                mm_reply(200, json!({"user_token": "0".repeat(56)}))
            }
        })
        .await;
        *musixmatch::test_endpoint().lock().unwrap() = Some((format!("{mm}/"), TEST_TIMEOUT));
        let err = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
            .await
            .expect_err("no usable token");
        assert_eq!(err.to_string(), "musixmatch: could not obtain a usertoken");
        let seen = seen.lock().unwrap();
        assert!(seen.iter().all(|t| t.starts_with("/token.get")), "{seen:?}");
    }

    // A stale stored token (e.g. one the retired desktop host issued) gets an
    // API 401 "renew": renew once, retry, and find the words.
    #[tokio::test]
    async fn stale_usertoken_is_renewed() {
        let _serial = SERIAL.lock().await;
        reset();
        musixmatch::seed_token(Some("stale-token"));
        let renewals = Arc::new(AtomicUsize::new(0));
        let mm = serve({
            let renewals = renewals.clone();
            move |t| {
                if t.starts_with("/token.get") {
                    renewals.fetch_add(1, Ordering::SeqCst);
                    mm_reply(200, json!({"user_token": "fresh-token"}))
                } else if t.contains("usertoken=stale-token") {
                    let body = json!({"message": {"header": {"status_code": 401, "hint": "renew"}}});
                    Reply::Http(200, body.to_string())
                } else {
                    mm_ok(t)
                }
            }
        })
        .await;
        *musixmatch::test_endpoint().lock().unwrap() = Some((format!("{mm}/"), TEST_TIMEOUT));
        let found = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
            .await
            .unwrap()
            .expect("found after renewal");
        assert!(found.lyrics.word_synced);
        assert_eq!(renewals.load(Ordering::SeqCst), 1);
    }

    // API 401 "captcha" is rate limiting, verified live: the token is kept
    // (no renewal — token.get would be refused too), and asking token.get
    // too often is answered the same way, after which it stops at once.
    #[tokio::test]
    async fn captcha_is_a_failure_without_renewal() {
        let _serial = SERIAL.lock().await;
        reset();
        let captcha = || {
            let body = json!({"message": {"header": {"status_code": 401, "hint": "captcha"}}});
            Reply::Http(200, body.to_string())
        };
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let mm = serve({
            let seen = seen.clone();
            move |t| {
                seen.lock().unwrap().push(t.to_string());
                captcha()
            }
        })
        .await;
        *musixmatch::test_endpoint().lock().unwrap() = Some((format!("{mm}/"), TEST_TIMEOUT));

        let err = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
            .await
            .expect_err("rate limited");
        assert_eq!(err.to_string(), "musixmatch: api status 401 (captcha)");
        assert_eq!(seen.lock().unwrap().len(), 1, "no renewal, no retry");
        assert_no_sentinel(&err);

        seen.lock().unwrap().clear();
        musixmatch::seed_token(None);
        let err = musixmatch::fetch_richsync("Song", "Artist", 200_000, false)
            .await
            .expect_err("token.get rate limited");
        assert_eq!(err.to_string(), "musixmatch: token.get api status 401 (captcha)");
        assert_eq!(seen.lock().unwrap().len(), 1, "token.get asked once");
    }

    // B27: a failing /search must not discard what /get already returned.
    #[tokio::test]
    async fn lrclib_search_failure_keeps_the_exact_candidate() {
        let _serial = SERIAL.lock().await;
        let lr = serve(|t| {
            if t.starts_with("/get") {
                let plain = json!({"plainLyrics": "Hello world\nHello again", "duration": 200.0});
                Reply::Http(200, plain.to_string())
            } else {
                Reply::Hang
            }
        })
        .await;
        *lrclib::test_endpoint().lock().unwrap() = Some((lr, TEST_TIMEOUT));

        // Plain lyrics are never "good enough", so the search pass runs.
        let fetched =
            lrclib::fetch_candidates("Song", "Artist", "Album", 200_000, usize::MAX, |_| true).await;
        assert_eq!(fetched.candidates.len(), 1);
        assert!(!fetched.candidates[0].lyrics.synced);
        assert_eq!(fetched.candidates[0].lyrics.lines.len(), 2);
        let failure = fetched.failure.expect("search failure reported");
        assert_eq!(failure.to_string(), "lrclib: timed out");
    }

    // --- The remembered version ---------------------------------------------

    /// Line starts (s) of the "true" timing; Musixmatch has it word-synced.
    const TIMES: [f64; 8] = [1.0, 4.3, 9.1, 12.0, 17.5, 21.2, 26.8, 30.1];

    fn lrc_record(id: i64, shift_s: f64) -> serde_json::Value {
        let synced: Vec<String> = TIMES
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let t = t + shift_s;
                format!("[{:02}:{:05.2}] Line {i}", (t / 60.0) as u64, t % 60.0)
            })
            .collect();
        json!({"id": id, "syncedLyrics": synced.join("\n"), "plainLyrics": "Line", "duration": 200.0})
    }

    /// Musixmatch with the true timing; `explicit` is the matched track's flag.
    fn mm_world(explicit: i64, hits: Arc<Mutex<Vec<String>>>) -> impl Fn(&str) -> Reply {
        move |t| {
            hits.lock().unwrap().push(t.split('?').next().unwrap().to_string());
            if t.starts_with("/matcher.track.get") {
                let track = json!({"has_richsync": 1, "commontrack_id": 7, "track_length": 200,
                    "explicit": explicit});
                mm_reply(200, json!({ "track": track }))
            } else if t.starts_with("/track.search") {
                mm_reply(200, json!({"track_list": []}))
            } else {
                let segs: Vec<serde_json::Value> = TIMES
                    .iter()
                    .enumerate()
                    .map(|(i, t)| {
                        json!({"ts": t, "te": t + 1.0, "x": format!("Line {i}"),
                            "l": [{"c": "Line ", "o": 0.0}, {"c": format!("{i}"), "o": 0.4}]})
                    })
                    .collect();
                let body = serde_json::to_string(&segs).unwrap();
                mm_reply(200, json!({"richsync": {"richsync_id": 55, "richsync_length": 200,
                    "richsync_body": body}}))
            }
        }
    }

    /// lrclib: `/get` = record 43 (5 s late), `/search` = `search`, and
    /// `/get/{id}` answered by `by_id`.
    fn lrclib_world(
        search: Vec<serde_json::Value>,
        by_id: impl Fn(&str) -> Reply + Send + Sync + 'static,
        hits: Arc<Mutex<Vec<String>>>,
    ) -> impl Fn(&str) -> Reply {
        move |t| {
            let path = t.split('?').next().unwrap().to_string();
            hits.lock().unwrap().push(path.clone());
            if let Some(id) = path.strip_prefix("/get/") {
                by_id(id)
            } else if path == "/get" {
                Reply::Http(200, lrc_record(43, 5.0).to_string())
            } else {
                Reply::Http(200, serde_json::Value::from(search.clone()).to_string())
            }
        }
    }

    fn song() -> Query<'static> {
        Query { track: "Song", artist: "Artist", album: "Album", duration_ms: 200_000, explicit: false }
    }

    /// The version a record has, as the frontend would have remembered it.
    async fn version_of(id: &str) -> super::Version {
        lrclib::by_id(id, 200_000).await.unwrap().unwrap().lyrics.version
    }

    fn remember(version: &super::Version, pinned: bool) -> super::Memory {
        super::Memory::Version(super::Remembered { version: version.clone(), pinned })
    }

    type Hits = Arc<Mutex<Vec<String>>>;

    async fn worlds(
        mm_explicit: i64,
        search: Vec<serde_json::Value>,
        by_id: impl Fn(&str) -> Reply + Send + Sync + 'static,
    ) -> (Hits, Hits) {
        let (mm_hits, lr_hits): (Hits, Hits) = Default::default();
        let mm = serve(mm_world(mm_explicit, mm_hits.clone())).await;
        let lr = serve(lrclib_world(search, by_id, lr_hits.clone())).await;
        point(&mm, &lr);
        (mm_hits, lr_hits)
    }

    fn record_42(id: &str) -> Reply {
        if id == "42" {
            Reply::Http(200, lrc_record(42, 0.0).to_string())
        } else {
            Reply::Http(404, "{}".into())
        }
    }

    // A calibrated (pinned) version comes back by id, in one request, even
    // though finer word timings exist.
    #[tokio::test]
    async fn pinned_version_comes_back_by_id() {
        let _serial = SERIAL.lock().await;
        reset();
        let (mm_hits, lr_hits) = worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;
        lr_hits.lock().unwrap().clear();

        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_eq!(got.version, v42);
        assert!(!got.partial);
        assert!(mm_hits.lock().unwrap().is_empty(), "nothing else asked");
        assert_eq!(*lr_hits.lock().unwrap(), ["/get/42"]);
    }

    // Unpinned: kept unless something strictly finer that passes the text
    // checks appears.
    #[tokio::test]
    async fn unpinned_version_switches_only_to_finer_text_consistent_timings() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![lrc_record(42, 0.0)], record_42).await;
        let v42 = version_of("42").await;
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version.provider, "musixmatch", "line → word upgrade");
        assert!(got.word_synced && !got.partial);

        // The word timings are the other edit's: the remembered line stays.
        reset();
        worlds(1, vec![lrc_record(42, 0.0)], record_42).await;
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version, v42);
        assert!(!got.partial);
    }

    // Gone (404) or edited (other timings under the same id): the best
    // available instead — a different version, so no offset carries over.
    #[tokio::test]
    async fn gone_or_changed_versions_fall_back_to_the_best() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;

        reset();
        worlds(0, vec![], |_| Reply::Http(404, "{}".into())).await;
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_eq!(got.version.provider, "musixmatch");
        assert!(!got.partial, "a real answer: the frontend re-remembers it");

        reset();
        worlds(0, vec![], |_| Reply::Http(200, lrc_record(42, 0.7).to_string())).await;
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_ne!(got.version.fingerprint, v42.fingerprint);
        assert_eq!(got.version.provider, "musixmatch");
    }

    // A pinned version whose id is gone still counts when another record
    // carries the very same timings (LRCLIB copies): the offset stays valid.
    #[tokio::test]
    async fn same_timings_under_another_id_are_the_remembered_version() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;

        reset();
        let (_, lr_hits) =
            worlds(0, vec![lrc_record(99, 0.0), lrc_record(43, 5.0)], |_| Reply::Http(404, "{}".into())).await;
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_eq!(got.version.id, "99");
        assert_eq!(got.version.fingerprint, v42.fingerprint);
        assert!(lr_hits.lock().unwrap().contains(&"/search".to_string()), "looked for copies");
    }

    // The pinned timings live on under another id while the pinned record
    // itself was re-timed and ranks higher: the copy is the version (the
    // offset stays valid), not the re-timed record.
    #[tokio::test]
    async fn a_copy_of_the_pinned_timings_beats_the_retimed_record() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;

        reset();
        let retimed = || lrc_record(42, 0.7);
        worlds(0, vec![retimed(), lrc_record(99, 0.0)], move |id| match id {
            "42" => Reply::Http(200, retimed().to_string()),
            "99" => Reply::Http(200, lrc_record(99, 0.0).to_string()),
            _ => Reply::Http(404, "{}".into()),
        })
        .await;
        // The re-timed record ranks above the copy (a lower id on a tie).
        let ranked = super::choose::rank(
            vec![
                lrclib::by_id("42", 200_000).await.unwrap().unwrap(),
                lrclib::by_id("99", 200_000).await.unwrap().unwrap(),
            ],
            false,
            200_000,
        );
        assert_eq!(ranked[0].1.lyrics.version.id, "42");
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_eq!(got.version.id, "99");
        assert_eq!(got.version.fingerprint, v42.fingerprint);
    }

    // --- Offsets from before versions existed (`Memory::Legacy`) -------------

    const LEGACY: super::Memory = super::Memory::Legacy { legacy: true };

    // The two shapes the frontend sends as `remembered`.
    #[test]
    fn memory_reads_both_ipc_shapes() {
        let v = json!({"provider": "lrclib", "id": "42", "fingerprint": "a1a1a1a1a1a1a1a1"});
        let m: super::Memory = serde_json::from_value(json!({"version": v, "pinned": true})).unwrap();
        assert!(matches!(m, super::Memory::Version(r) if r.pinned && r.version.id == "42"));
        let m: super::Memory = serde_json::from_value(json!({"legacy": true})).unwrap();
        assert!(matches!(m, super::Memory::Legacy { legacy: true }));
    }

    /// The HUMBLE. [clean] shape: Musixmatch's richsync made for a cut 7 s
    /// longer and running 7 s late, with the track's own length unknown (the
    /// old pipeline trusted it outright); two distinct LRCLIB timings in time.
    /// `mm_down`: every Musixmatch request answers 503.
    async fn humble_clean(mm_down: bool) -> (Hits, Hits) {
        let (mm_hits, lr_hits): (Hits, Hits) = Default::default();
        let mm = serve({
            let hits = mm_hits.clone();
            move |t| {
                hits.lock().unwrap().push(t.split('?').next().unwrap().to_string());
                if mm_down {
                    return Reply::Http(503, "<html>down</html>".into());
                }
                if t.starts_with("/matcher.track.get") {
                    let track = json!({"has_richsync": 1, "commontrack_id": 7, "track_length": 0, "explicit": 0});
                    return mm_reply(200, json!({ "track": track }));
                }
                let segs: Vec<serde_json::Value> = TIMES
                    .iter()
                    .enumerate()
                    .map(|(i, t)| json!({"ts": t + 7.0, "x": format!("Line {i}"), "l": [{"c": "Line", "o": 0.0}]}))
                    .collect();
                let body = serde_json::to_string(&segs).unwrap();
                mm_reply(200, json!({"richsync": {"richsync_id": 55, "richsync_length": 207, "richsync_body": body}}))
            }
        })
        .await;
        let lr = serve({
            let hits = lr_hits.clone();
            move |t| {
                let path = t.split('?').next().unwrap().to_string();
                hits.lock().unwrap().push(path.clone());
                match path.as_str() {
                    "/get" => Reply::Http(404, "{}".into()),
                    "/get/43" => Reply::Http(200, lrc_record(43, 0.0).to_string()),
                    "/search" => Reply::Http(200, json!([lrc_record(43, 0.0), lrc_record(44, 0.3)]).to_string()),
                    _ => Reply::Http(404, "{}".into()),
                }
            }
        })
        .await;
        point(&mm, &lr);
        (mm_hits, lr_hits)
    }

    // An old offset was calibrated against what the old pipeline showed: its
    // pick comes back, marked, though the new ranking picks otherwise — and
    // once remembered (pinned) it comes back by id.
    #[tokio::test]
    async fn a_legacy_offset_gets_the_old_pipelines_pick() {
        let _serial = SERIAL.lock().await;
        reset();
        humble_clean(false).await;
        let old = super::fetch(&song(), Some(&LEGACY)).await.unwrap().unwrap();
        assert_eq!(old.version.id, "7:55");
        assert!(old.legacy && !old.partial);

        let new = super::fetch(&song(), None).await.unwrap().unwrap();
        assert_eq!(new.version.id, "43", "the new ranking prefers the timing in time");
        assert!(!new.legacy);

        reset();
        let (mm_hits, lr_hits) = humble_clean(false).await;
        let again = super::fetch(&song(), Some(&remember(&old.version, true))).await.unwrap().unwrap();
        assert_eq!(again.version, old.version);
        assert!(!again.legacy);
        assert_eq!(*mm_hits.lock().unwrap(), ["/track.richsync.get"]);
        assert!(lr_hits.lock().unwrap().is_empty());
    }

    // Nothing timed in the old pipeline: the best available, unmarked (the
    // frontend drops the offset). Its LRCLIB read only the first 8 search
    // results; here only the 9th has lyrics.
    #[tokio::test]
    async fn a_legacy_offset_without_an_old_pick_gets_the_best_unmarked() {
        let _serial = SERIAL.lock().await;
        reset();
        let mm = serve(|_| mm_reply(404, json!(""))).await;
        let lr = serve(|t| {
            if t.starts_with("/search") {
                let mut items = vec![json!({"id": 1, "syncedLyrics": "", "plainLyrics": ""}); 8];
                items.push(lrc_record(42, 0.0));
                Reply::Http(200, serde_json::Value::from(items).to_string())
            } else {
                Reply::Http(404, "{}".into())
            }
        })
        .await;
        point(&mm, &lr);
        let got = super::fetch(&song(), Some(&LEGACY)).await.unwrap().unwrap();
        assert_eq!(got.version.id, "42");
        assert!(!got.legacy && !got.partial);
    }

    // The old pipeline's pick is unknowable while a provider fails: whatever
    // stands in is partial and unmarked, and the offset waits.
    #[tokio::test]
    async fn a_legacy_offset_waits_out_an_outage() {
        let _serial = SERIAL.lock().await;
        reset();
        humble_clean(true).await;
        let got = super::fetch(&song(), Some(&LEGACY)).await.unwrap().unwrap();
        assert_eq!(got.version.provider, "lrclib");
        assert!(got.partial && !got.legacy);
    }

    // An outage never quietly replaces the remembered version: the stand-in
    // is partial (the frontend won't re-remember it), and when the
    // remembered record is reachable it is what comes back.
    #[tokio::test]
    async fn outages_never_replace_the_remembered_version_quietly() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;

        // The remembered record times out: Musixmatch stands in, partial.
        reset();
        worlds(0, vec![], |_| Reply::Hang).await;
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_ne!(got.version, v42);
        assert!(got.partial);

        // Musixmatch is down while an unpinned line version is remembered:
        // it comes back, partial (the upgrade check is retried later).
        reset();
        let lr_hits: Hits = Default::default();
        let mm = serve(|_| Reply::Http(503, "<html>down</html>".into())).await;
        let lr = serve(lrclib_world(vec![lrc_record(42, 0.0), lrc_record(43, 5.0)], record_42, lr_hits)).await;
        point(&mm, &lr);
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version, v42);
        assert!(got.partial);
    }

    // A track remembered to have lyrics, its provider failing and nothing
    // else found: an outage (retried), never a cached "no lyrics".
    #[tokio::test]
    async fn a_failed_lookup_of_remembered_lyrics_is_not_no_lyrics() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], |_| Reply::Http(404, "{}".into())).await;
        let first = super::fetch(&song(), None).await.unwrap().unwrap();
        assert_eq!(first.version.provider, "musixmatch");

        // Musixmatch rate-limits (401 "captcha"); LRCLIB has nothing.
        reset();
        let mm = serve(|_| {
            let body = json!({"message": {"header": {"status_code": 401, "hint": "captcha"}}});
            Reply::Http(200, body.to_string())
        })
        .await;
        let lr = serve(|t| {
            if t.starts_with("/search") {
                Reply::Http(200, "[]".into())
            } else {
                Reply::Http(404, "{}".into())
            }
        })
        .await;
        point(&mm, &lr);
        for pinned in [false, true] {
            expire_all();
            let got = super::fetch(&song(), Some(&remember(&first.version, pinned))).await;
            assert!(got.is_err(), "pinned {pinned}: {got:?}");
        }
    }

    // Remembered word timings need one request: nothing finer exists.
    #[tokio::test]
    async fn remembered_word_timings_need_one_request() {
        let _serial = SERIAL.lock().await;
        reset();
        let (mm_hits, lr_hits) = worlds(0, vec![], record_42).await;
        let first = super::fetch(&song(), None).await.unwrap().unwrap();
        assert_eq!(first.version.provider, "musixmatch");
        assert_eq!(first.version.id, "7:55");

        reset();
        mm_hits.lock().unwrap().clear();
        lr_hits.lock().unwrap().clear();
        let again = super::fetch(&song(), Some(&remember(&first.version, false))).await.unwrap().unwrap();
        assert_eq!(again.version, first.version);
        assert_eq!(*mm_hits.lock().unwrap(), ["/track.richsync.get"]);
        assert!(lr_hits.lock().unwrap().is_empty());
    }

    // The picker lists each distinct timing once, best first.
    #[tokio::test]
    async fn versions_collapse_copies() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![lrc_record(42, 0.0), lrc_record(99, 0.0), lrc_record(43, 5.0)], record_42).await;
        let list = super::versions(&song()).await.unwrap();
        let ids: Vec<&str> = list.iter().map(|v| v.version.id.as_str()).collect();
        assert_eq!(ids, ["7:55", "42", "43"]);
        assert_eq!(list[0].granularity, "word");
        assert!(list.iter().all(|v| v.text_ok));
    }

    // Live smoke test of the candidate scoring — run explicitly:
    //   cargo test --lib lyrics_pick_smoke -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn lyrics_pick_smoke() {
        for (track, artist, dur, explicit) in [
            ("HUMBLE.", "Kendrick Lamar", 177_000, true),
            ("HUMBLE.", "Kendrick Lamar", 177_000, false),
            ("The Real Slim Shady", "Eminem", 284_200, true),
            ("The Real Slim Shady", "Eminem", 284_200, false),
        ] {
            match fetch(track, artist, "The Marshall Mathers LP", dur, explicit).await {
                Ok(Some(ly)) => println!(
                    "explicit={explicit} -> source={} word={} synced={} lines={} censored={} profane={}",
                    ly.source,
                    ly.word_synced,
                    ly.synced,
                    ly.lines.len(),
                    super::choose::is_censored(&ly),
                    super::choose::contains_profanity(&ly),
                ),
                Ok(None) => println!("explicit={explicit} -> none found"),
                Err(e) => println!("explicit={explicit} -> ERROR {e}"),
            }
        }
    }
}
