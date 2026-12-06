//! The lyrics choice as it was before versions existed, kept for one job:
//! finding the version a timing offset from that time was calibrated
//! against. Those offsets (the frontend's old `strata.lyricOffsets`) were
//! made against whatever this pipeline showed, so an old offset may only
//! ever apply to this pipeline's pick. A faithful copy of that selection.

use super::choose::{contains_profanity, granularity, Candidate};
use super::{lrclib, musixmatch, warn, Lyrics, Query};

pub async fn pick(q: &Query<'_>, failures: &mut Vec<String>) -> Option<Lyrics> {
    let mm = match musixmatch::legacy_richsync(q.track, q.artist, q.duration_ms).await {
        Ok(c) => c,
        Err(e) => {
            warn(format!("musixmatch richsync unavailable: {e}"));
            failures.push(e.to_string());
            None
        }
    };
    let text_ok = |ly: &Lyrics| {
        if q.explicit {
            !starred(ly) && contains_profanity(ly)
        } else {
            !contains_profanity(ly)
        }
    };
    if let Some(c) = mm.as_ref() {
        if c.duration_delta_s.is_none_or(|d| d.abs() <= 4) && text_ok(&c.lyrics) {
            return mm.map(|c| c.lyrics);
        }
    }

    let fetched = lrclib::fetch_candidates(q.track, q.artist, q.album, q.duration_ms, 8, |found| {
        !found.iter().any(|c| c.lyrics.synced && text_ok(&c.lyrics))
    })
    .await;
    if let Some(e) = fetched.failure {
        warn(format!("lrclib lookup incomplete: {e}"));
        failures.push(e.to_string());
    }
    let all: Vec<Candidate> = mm.into_iter().chain(fetched.candidates).collect();
    let any_profane = all.iter().any(|c| contains_profanity(&c.lyrics));
    let mut best: Option<(i32, Lyrics)> = None;
    for c in all {
        let delta = if c.exact { Some(0) } else { c.duration_delta_s };
        let s = score(&c.lyrics, q.explicit, delta, any_profane);
        if best.as_ref().is_none_or(|(b, _)| s > *b) {
            best = Some((s, c.lyrics));
        }
    }
    best.map(|(_, ly)| ly)
}

fn starred(ly: &Lyrics) -> bool {
    ly.lines
        .iter()
        .map(|l| l.text.matches('*').count())
        .sum::<usize>()
        >= 3
}

fn score(ly: &Lyrics, explicit: bool, duration_delta_s: Option<i64>, any_profane: bool) -> i32 {
    let mut s = [0, 18, 30][granularity(ly) as usize];
    if explicit {
        s += if starred(ly) { -18 } else { 12 };
        if contains_profanity(ly) {
            s += 4;
        } else if any_profane {
            s -= 20;
        }
    } else if contains_profanity(ly) {
        s -= 16;
    }
    s += match duration_delta_s.map(i64::abs) {
        Some(d) if d <= 3 => 8,
        Some(d) if d <= 10 => 3,
        Some(_) => -10,
        None => 0,
    };
    if ly.lines.len() >= 6 {
        s += 3;
    }
    s
}
