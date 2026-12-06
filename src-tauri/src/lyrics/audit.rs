//! Live lyrics-choice audit (docs/LYRICS_CHOICE_2026-10-26.md). All ignored
//! tests, run explicitly:
//!
//!   LYRICS_CAPTURE=<file> cargo test --lib lyrics_capture -- --ignored --nocapture
//!     asks the providers about every sample, exactly the way the app does
//!     (every request goes through the recorder below), and writes the raw
//!     replies to `<file>` — real lyrics, so keep it OUT of the repo. One
//!     `token.get`, then about three Musixmatch calls per track, spaced out
//!     (Musixmatch answers "captcha" when asked too fast).
//!
//!   LYRICS_REPLAY=<file> cargo test --lib lyrics_replay -- --ignored --nocapture
//!     replays a capture offline: what `fetch` picks for every sample, what
//!     the pre-version pipeline picks (`legacy.rs`), the ranked candidates
//!     with their scores, and whether the ranking survives a shuffled input. With LYRICS_FIXTURE=<path> it also writes the
//!     compact, text-free candidate fixture the unit tests use.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::choose::{self, Candidate};
use super::{musixmatch, LyricLine, LyricWord, Lyrics, Query, Version};

/// (track, primary artist, album, duration ms, explicit variants to score).
pub(super) const SAMPLES: [(&str, &str, &str, u64, &[bool]); 15] = [
    (
        "HUMBLE.",
        "Kendrick Lamar",
        "DAMN.",
        177_000,
        &[true, false],
    ),
    (
        "The Real Slim Shady",
        "Eminem",
        "The Marshall Mathers LP",
        284_200,
        &[true, false],
    ),
    (
        "WAP (feat. Megan Thee Stallion)",
        "Cardi B",
        "WAP (feat. Megan Thee Stallion)",
        187_541,
        &[true, false],
    ),
    ("God's Plan", "Drake", "Scorpion", 198_973, &[true, false]),
    (
        "Rap God",
        "Eminem",
        "The Marshall Mathers LP2",
        363_520,
        &[true],
    ),
    (
        "Bohemian Rhapsody - Remastered 2011",
        "Queen",
        "A Night At The Opera (2011 Remaster)",
        354_320,
        &[false],
    ),
    (
        "Hotel California - 2013 Remaster",
        "Eagles",
        "Hotel California (2013 Remaster)",
        391_376,
        &[false],
    ),
    (
        "Hotel California - Live On MTV, 1994",
        "Eagles",
        "Hell Freezes Over (Remaster 2018)",
        434_000,
        &[false],
    ),
    (
        "Smells Like Teen Spirit",
        "Nirvana",
        "Nevermind (Remastered)",
        301_920,
        &[false],
    ),
    (
        "Blinding Lights",
        "The Weeknd",
        "After Hours",
        200_040,
        &[false],
    ),
    (
        "Mr. Brightside",
        "The Killers",
        "Hot Fuss",
        222_973,
        &[false],
    ),
    (
        "Motion Sickness",
        "Phoebe Bridgers",
        "Stranger in the Alps",
        229_800,
        &[false],
    ),
    ("Hoppípolla", "Sigur Rós", "Takk...", 268_000, &[false]),
    ("Despacito", "Luis Fonsi", "VIDA", 229_360, &[false]),
    (
        "DÁKITI",
        "Bad Bunny",
        "EL ÚLTIMO TOUR DEL MUNDO",
        205_090,
        &[true],
    ),
];

// --- Recorder -----------------------------------------------------------------

/// While `Some`, every provider reply is appended here (capture only).
static RECORDING: Mutex<Option<Vec<Value>>> = Mutex::new(None);

/// Request parameters that identify a request (never the credential).
fn request_key(path: &str, params: &[(String, String)]) -> String {
    let mut kept: Vec<String> = params
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "usertoken" | "app_id" | "format"))
        .map(|(k, v)| format!("{k}={v}"))
        .collect();
    kept.sort();
    format!("{}?{}", path.trim_start_matches('/'), kept.join("&"))
}

/// Called by both providers with every reply they get (tests only).
pub(super) fn record(path: &str, params: &[(&str, &str)], status: u16, body: &str) {
    if let Some(log) = RECORDING.lock().unwrap().as_mut() {
        let owned: Vec<(String, String)> = params
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        let key = request_key(path, &owned);
        if log.iter().any(|r| r["key"] == key.as_str()) {
            return;
        }
        let body: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        log.push(json!({ "key": key, "status": status, "body": body }));
    }
}

fn query(
    track: &'static str,
    artist: &'static str,
    album: &'static str,
    ms: u64,
    explicit: bool,
) -> Query<'static> {
    Query {
        track,
        artist,
        album,
        duration_ms: ms,
        explicit,
    }
}

#[tokio::test]
#[ignore]
async fn lyrics_capture() {
    let Ok(path) = std::env::var("LYRICS_CAPTURE") else {
        panic!("set LYRICS_CAPTURE=<file outside the repo>");
    };
    musixmatch::seed_token(None);
    *RECORDING.lock().unwrap() = Some(Vec::new());
    for (track, artist, album, ms, variants) in SAMPLES {
        for &explicit in variants {
            // The picker's gather asks everything the app could ask.
            match super::versions(&query(track, artist, album, ms, explicit)).await {
                Ok(v) => println!("{track} [explicit={explicit}]: {} versions", v.len()),
                Err(e) => println!("{track} [explicit={explicit}]: ERROR {e}"),
            }
            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    }
    let calls = RECORDING.lock().unwrap().take().unwrap();
    let text = serde_json::to_string_pretty(&json!({ "calls": calls })).unwrap();
    // The replies must not echo the credential back (checked, never printed).
    if let Some(token) = musixmatch::current_token() {
        assert!(
            !text.contains(&token),
            "a reply carried the usertoken; nothing written"
        );
    }
    std::fs::write(&path, text).unwrap();
    println!("wrote {} replies to {path}", calls.len());
}

// --- Replay -------------------------------------------------------------------

/// The captured reply for one request target. Records fetched by id
/// (`/get/{id}`) come from any captured record with that id.
fn replay_reply(calls: &[Value], target: &str) -> super::tests::Reply {
    use super::tests::Reply;
    let (path, q) = target.split_once('?').unwrap_or((target, ""));
    let params: Vec<(String, String)> = url::form_urlencoded::parse(q.as_bytes())
        .into_owned()
        .collect();
    let key = request_key(path, &params);
    if let Some(r) = calls.iter().find(|r| r["key"] == key.as_str()) {
        return Reply::Http(
            r["status"].as_u64().unwrap_or(500) as u16,
            r["body"].to_string(),
        );
    }
    if let Some(id) = path
        .strip_prefix("/get/")
        .and_then(|i| i.parse::<i64>().ok())
    {
        let record = calls
            .iter()
            .flat_map(|r| match &r["body"] {
                Value::Array(items) => items.clone(),
                other => vec![other.clone()],
            })
            .find(|r| r["id"].as_i64() == Some(id));
        return record.map_or(Reply::Http(404, "{}".into()), |r| {
            Reply::Http(200, r.to_string())
        });
    }
    if path.contains('.') {
        // A Musixmatch request the capture never made: an API miss.
        let miss = json!({"message": {"header": {"status_code": 404}, "body": ""}});
        return Reply::Http(200, miss.to_string());
    }
    Reply::Http(404, "{}".into())
}

fn describe(ly: &Lyrics) -> String {
    let times: Vec<u64> = ly.lines.iter().filter_map(|l| l.time_ms).collect();
    format!(
        "{}:{} {} lines={} first={:?} last={:?} censored={} profane={}",
        ly.version.provider,
        ly.version.id,
        ["plain", "line", "word"][choose::granularity(ly) as usize],
        ly.lines.len(),
        times.first(),
        times.last(),
        choose::is_censored(ly),
        choose::contains_profanity(ly),
    )
}

#[tokio::test]
#[ignore]
async fn lyrics_replay() {
    let Ok(path) = std::env::var("LYRICS_REPLAY") else {
        panic!("set LYRICS_REPLAY=<capture file>");
    };
    let cap: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let calls = Arc::new(cap["calls"].as_array().cloned().unwrap_or_default());
    let _serial = super::tests::SERIAL.lock().await;
    super::tests::reset();
    let base = super::tests::serve({
        let calls = calls.clone();
        move |t| replay_reply(&calls, t)
    })
    .await;
    super::tests::point(&base, &base);
    let mut fixture = Vec::new();
    for (track, artist, album, ms, variants) in SAMPLES {
        let mut cases = Vec::new();
        let mut all: Vec<Candidate> = Vec::new();
        for &explicit in variants {
            let q = query(track, artist, album, ms, explicit);
            super::cache().lock().unwrap().clear();
            let picked = super::fetch(&q, None).await;
            let edit = if explicit { "explicit" } else { "clean" };
            println!("\n== {track} [{edit}]");
            match &picked {
                Ok(Some(ly)) => println!("  pick: {} partial={}", describe(ly), ly.partial),
                Ok(None) => println!("  pick: none"),
                Err(e) => println!("  pick: ERROR {e}"),
            }
            // What the pre-version pipeline shows (where old offsets belong).
            let mut failures = Vec::new();
            match super::legacy::pick(&q, &mut failures).await {
                Some(ly) => println!("  legacy: {} failures={}", describe(&ly), failures.len()),
                None => println!("  legacy: none failures={}", failures.len()),
            }
            let mut failures = Vec::new();
            let (candidates, _) = super::gather(&q, true, &mut failures).await;
            let ranked = choose::rank(candidates.clone(), explicit, ms);
            let mut shown = Vec::new();
            for (s, c) in &ranked {
                if shown.contains(&c.lyrics.version.fingerprint) {
                    continue;
                }
                shown.push(c.lyrics.version.fingerprint.clone());
                println!(
                    "  {s:>4} {} dd={:?} exact={} mxm_explicit={:?} text_ok={}",
                    describe(&c.lyrics),
                    c.duration_delta_s,
                    c.exact,
                    c.explicit,
                    choose::text_ok(c, explicit)
                );
            }
            // Order independence: reversed and rotated inputs rank the same.
            let top = |v: Vec<Candidate>| {
                choose::rank(v, explicit, ms)
                    .first()
                    .map(|(_, c)| c.lyrics.version.clone())
            };
            let mut reversed = candidates.clone();
            reversed.reverse();
            let mut rotated = candidates.clone();
            rotated.rotate_left(candidates.len() / 2);
            let same =
                top(reversed) == top(candidates.clone()) && top(rotated) == top(candidates.clone());
            println!("  order-independent: {same}");
            cases.push(json!({
                "explicit": explicit,
                "pick": picked.ok().flatten().map(|ly| ly.version.id),
                "best": ranked.first().map(|(_, c)| c.lyrics.version.id.clone()),
            }));
            for c in candidates {
                if !all.iter().any(|o| o.lyrics.version == c.lyrics.version) {
                    all.push(c);
                }
            }
        }
        if !FIXTURE_SKIPS.contains(&track) {
            let mut timings = serde_json::Map::new();
            for c in &all {
                timings
                    .entry(c.lyrics.version.fingerprint.clone())
                    .or_insert_with(|| compact_timing(&c.lyrics));
            }
            let records: Vec<Value> = all.iter().map(compact_record).collect();
            fixture.push(json!({
                "track": track, "duration_ms": ms, "cases": cases,
                "timings": timings, "records": records,
            }));
        }
    }
    if let Ok(out) = std::env::var("LYRICS_FIXTURE") {
        std::fs::write(&out, serde_json::to_string(&fixture).unwrap()).unwrap();
        println!("\nwrote the fixture to {out}");
    }
}

// --- Text-free fixture ----------------------------------------------------------

/// Samples whose every candidate agrees (Musixmatch confirmed, nothing to
/// decide) stay out of the fixture to keep it small.
const FIXTURE_SKIPS: [&str; 5] = [
    "Hotel California - 2013 Remaster",
    "Smells Like Teen Spirit",
    "Blinding Lights",
    "Mr. Brightside",
    "Despacito",
];

/// One timing without its lyrics: times kept, each line's text replaced by a
/// short hash of its comparable form (so alignment still pairs the same
/// lines) plus markers that keep the explicit/clean verdicts — one "fuck"
/// per profane token, the line's asterisks, one "sh- x" per dash cut. Lines
/// are `[time, text]`, `[time, text, end, last word]` when word-synced, or
/// `[null, text]` unsynced. `fixture_candidates` turns it back.
fn compact_timing(ly: &Lyrics) -> Value {
    use sha2::{Digest, Sha256};
    let lines: Vec<Value> = ly
        .lines
        .iter()
        .map(|l| {
            let norm: String = l
                .text
                .chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect();
            let mut text: String = if norm.is_empty() {
                String::new()
            } else {
                Sha256::digest(norm.as_bytes())[..2]
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect()
            };
            let (stars, cuts) = choose::censor_marks(&l.text);
            text += &" fuck".repeat(choose::profane_hits(&l.text));
            if stars > 0 {
                text += &format!(" {}", "*".repeat(stars));
            }
            // " sh- x", not " sh-": back to back, "sh- sh-" reads as a stutter.
            text += &" sh- x".repeat(cuts);
            let text = text.trim();
            match &l.words {
                Some(w) if ly.word_synced => {
                    json!([l.time_ms, text, l.end_ms, w.last().map(|w| w.time_ms)])
                }
                _ => json!([l.time_ms, text]),
            }
        })
        .collect();
    json!({ "synced": ly.synced, "word": ly.word_synced, "lines": lines })
}

fn compact_record(c: &Candidate) -> Value {
    let v = &c.lyrics.version;
    json!({
        "provider": v.provider, "id": v.id, "fp": v.fingerprint,
        "exact": c.exact, "explicit": c.explicit, "dd": c.duration_delta_s,
    })
}

/// A fixture sample's records back as candidates (synthetic text, real
/// timings and ids).
pub(super) fn fixture_candidates(sample: &Value) -> Vec<Candidate> {
    let records = sample["records"].as_array().unwrap();
    records
        .iter()
        .map(|r| {
            let fp = r["fp"].as_str().unwrap();
            let t = &sample["timings"][fp];
            let word = t["word"].as_bool().unwrap_or(false);
            let lines = t["lines"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| {
                    let time_ms = l[0].as_u64();
                    LyricLine {
                        time_ms,
                        text: l[1].as_str().unwrap_or("").to_string(),
                        words: match (word, time_ms, l[3].as_u64()) {
                            (true, Some(t), Some(w)) => Some(vec![
                                LyricWord {
                                    time_ms: t,
                                    text: String::new(),
                                },
                                LyricWord {
                                    time_ms: w,
                                    text: String::new(),
                                },
                            ]),
                            _ => None,
                        },
                        end_ms: l[2].as_u64(),
                    }
                })
                .collect();
            let provider = r["provider"].as_str().unwrap().to_string();
            Candidate {
                lyrics: Lyrics {
                    synced: t["synced"].as_bool().unwrap_or(false),
                    word_synced: word,
                    lines,
                    source: provider.clone(),
                    partial: false,
                    legacy: false,
                    version: Version {
                        provider,
                        id: r["id"].as_str().unwrap().to_string(),
                        fingerprint: fp.to_string(),
                    },
                },
                duration_delta_s: r["dd"].as_i64(),
                exact: r["exact"].as_bool().unwrap_or(false),
                explicit: r["explicit"].as_bool(),
            }
        })
        .collect()
}
