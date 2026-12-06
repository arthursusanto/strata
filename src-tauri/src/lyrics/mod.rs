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
    pub synced: bool,
    pub word_synced: bool,
    pub lines: Vec<LyricLine>,
    pub source: String,
    pub partial: bool,
    pub version: Version,
    pub legacy: bool,
}

/// The fingerprint is the identity a timing offset is tied to, stable across
/// restarts and releases as long as the parsers are: LRCLIB holds
/// byte-identical copies of one timing under many ids, and any of them takes
/// the same offset.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub provider: String,
    pub id: String,
    pub fingerprint: String,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Remembered {
    pub version: Version,
    pub pinned: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(untagged)]
pub enum Memory {
    Version(Remembered),
    Legacy { legacy: bool },
}

#[derive(Serialize, Clone, Debug)]
pub struct VersionInfo {
    pub version: Version,
    pub granularity: &'static str,
    pub duration_delta_s: Option<i64>,
    pub lines: usize,
    pub text_ok: bool,
}

#[derive(Serialize, Clone, Debug)]
pub struct LyricLine {
    pub time_ms: Option<u64>,
    pub text: String,
    pub words: Option<Vec<LyricWord>>,
    pub end_ms: Option<u64>,
}

#[derive(Serialize, Clone, Debug)]
pub struct LyricWord {
    pub time_ms: u64,
    /// Word text including trailing whitespace, so concatenation rebuilds the
    /// line exactly.
    pub text: String,
}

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
        cache.clear();
    }
    cache.insert(key, Entry { lyrics, expires });
}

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

/// Only sanitized errors may be formatted into `msg`.
fn warn(msg: String) {
    #[cfg(test)]
    tests::LOG.lock().unwrap().push(msg.clone());
    eprintln!("[lyrics] {msg}");
}

pub struct Query<'a> {
    pub track: &'a str,
    /// Primary artist only: lyric databases index by main artist.
    pub artist: &'a str,
    pub album: &'a str,
    pub duration_ms: u64,
    pub explicit: bool,
}

async fn gather(q: &Query<'_>, exhaustive: bool, failures: &mut Vec<String>) -> (Vec<Candidate>, bool) {
    let sound = |c: &Candidate| {
        choose::text_confirmed(c, q.explicit) && choose::timing_penalty(&c.lyrics, q.duration_ms) == 0
    };
    let mm = match musixmatch::fetch_richsync(q.track, q.artist, q.duration_ms, q.explicit).await {
        Ok(v) => v,
        Err(e) => {
            warn(format!("musixmatch richsync unavailable: {e}"));
            failures.push(e.to_string());
            None
        }
    };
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

fn find_version<'a>(ranked: &'a [(i32, Candidate)], v: &Version) -> Option<&'a Candidate> {
    let cands = || ranked.iter().map(|(_, c)| c);
    cands()
        .find(|c| c.lyrics.version.fingerprint == v.fingerprint)
        .or_else(|| cands().find(|c| c.lyrics.version.provider == v.provider && c.lyrics.version.id == v.id))
}

fn finish(key: String, result: Option<Lyrics>, failures: &[String]) -> Option<Lyrics> {
    let partial = !failures.is_empty();
    let result = result.map(|ly| Lyrics { partial, ..ly });
    let expires = (result.is_none() || partial).then(|| Instant::now() + NEGATIVE_TTL);
    put(key, result.clone(), expires);
    result
}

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

    if legacy {
        let old = legacy::pick(q, &mut failures).await;
        if let Some(ly) = old.filter(|ly| ly.synced && failures.is_empty()) {
            return Ok(finish(key, Some(Lyrics { legacy: true, ..ly }), &failures));
        }
    }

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
                None => best,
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
    // (which the frontend caches).
    if pick.is_none() && (lrclib_failed || ((remembered.is_some() || legacy) && !failures.is_empty())) {
        return Err(Error::Other(format!(
            "lyrics unavailable: {}",
            failures.join("; ")
        )));
    }
    Ok(finish(key, pick.map(|c| c.lyrics), &failures))
}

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
            continue;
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

    pub(super) static LOG: Mutex<Vec<String>> = Mutex::new(Vec::new());

    /// The endpoints, token cache, result cache and log are process-wide, so
    /// the offline tests run one at a time.
    pub(super) static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    const SENTINEL: &str = "synthetic-usertoken-SENTINEL";
    const TEST_TIMEOUT: Duration = Duration::from_millis(300);

    pub(super) enum Reply {
        Hang,
        Http(u16, String),
    }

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

    fn mm_reply(status: i64, body: serde_json::Value) -> Reply {
        Reply::Http(
            200,
            json!({"message": {"header": {"status_code": status}, "body": body}}).to_string(),
        )
    }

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

    fn expire_all() {
        for entry in super::cache().lock().unwrap().values_mut() {
            entry.expires = entry.expires.map(|_| Instant::now());
        }
    }

    fn assert_no_sentinel(err: &super::Error) {
        assert!(!err.to_string().contains(SENTINEL), "display: {err}");
        assert!(!format!("{err:?}").contains(SENTINEL), "debug: {err:?}");
    }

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

        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|t| t.contains(SENTINEL)));
    }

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

        let fetched =
            lrclib::fetch_candidates("Song", "Artist", "Album", 200_000, usize::MAX, |_| true).await;
        assert_eq!(fetched.candidates.len(), 1);
        assert!(!fetched.candidates[0].lyrics.synced);
        assert_eq!(fetched.candidates[0].lyrics.lines.len(), 2);
        let failure = fetched.failure.expect("search failure reported");
        assert_eq!(failure.to_string(), "lrclib: timed out");
    }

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

    #[tokio::test]
    async fn unpinned_version_switches_only_to_finer_text_consistent_timings() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![lrc_record(42, 0.0)], record_42).await;
        let v42 = version_of("42").await;
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version.provider, "musixmatch", "line → word upgrade");
        assert!(got.word_synced && !got.partial);

        reset();
        worlds(1, vec![lrc_record(42, 0.0)], record_42).await;
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version, v42);
        assert!(!got.partial);
    }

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

    const LEGACY: super::Memory = super::Memory::Legacy { legacy: true };

    #[test]
    fn memory_reads_both_ipc_shapes() {
        let v = json!({"provider": "lrclib", "id": "42", "fingerprint": "a1a1a1a1a1a1a1a1"});
        let m: super::Memory = serde_json::from_value(json!({"version": v, "pinned": true})).unwrap();
        assert!(matches!(m, super::Memory::Version(r) if r.pinned && r.version.id == "42"));
        let m: super::Memory = serde_json::from_value(json!({"legacy": true})).unwrap();
        assert!(matches!(m, super::Memory::Legacy { legacy: true }));
    }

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

    #[tokio::test]
    async fn a_legacy_offset_waits_out_an_outage() {
        let _serial = SERIAL.lock().await;
        reset();
        humble_clean(true).await;
        let got = super::fetch(&song(), Some(&LEGACY)).await.unwrap().unwrap();
        assert_eq!(got.version.provider, "lrclib");
        assert!(got.partial && !got.legacy);
    }

    #[tokio::test]
    async fn outages_never_replace_the_remembered_version_quietly() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], record_42).await;
        let v42 = version_of("42").await;

        reset();
        worlds(0, vec![], |_| Reply::Hang).await;
        let got = super::fetch(&song(), Some(&remember(&v42, true))).await.unwrap().unwrap();
        assert_ne!(got.version, v42);
        assert!(got.partial);

        reset();
        let lr_hits: Hits = Default::default();
        let mm = serve(|_| Reply::Http(503, "<html>down</html>".into())).await;
        let lr = serve(lrclib_world(vec![lrc_record(42, 0.0), lrc_record(43, 5.0)], record_42, lr_hits)).await;
        point(&mm, &lr);
        let got = super::fetch(&song(), Some(&remember(&v42, false))).await.unwrap().unwrap();
        assert_eq!(got.version, v42);
        assert!(got.partial);
    }

    #[tokio::test]
    async fn a_failed_lookup_of_remembered_lyrics_is_not_no_lyrics() {
        let _serial = SERIAL.lock().await;
        reset();
        worlds(0, vec![], |_| Reply::Http(404, "{}".into())).await;
        let first = super::fetch(&song(), None).await.unwrap().unwrap();
        assert_eq!(first.version.provider, "musixmatch");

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
}
