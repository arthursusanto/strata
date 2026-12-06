//! Choosing between lyrics candidates — pure functions, no I/O.
//!
//! The ladder (docs/LYRICS_CHOICE_2026-10-26.md has the live evidence):
//!   1. The words must be the words in the audio, both directions: an
//!      explicit track wants the uncensored transcription, a clean track
//!      wants no profanity. Censoring comes as asterisks ("f**k") or, on
//!      Musixmatch, as words cut off with a dash ("sh-", "wh-").
//!   2. Sync granularity: word > line > plain.
//!   3. Sync quality: the record's recording length against the track's,
//!      timings that fit inside the track, no fake sync (stacked or evenly
//!      spaced stamps), and agreement with the other distinct timings.
//!      LRCLIB holds many byte-identical copies of one timing under other
//!      albums and lengths, so agreement counts distinct timings
//!      (fingerprints), never records.
//!   4. Ties break on a fixed key, so the same candidates always give the
//!      same pick whatever order the providers listed them in.

use std::cmp::Reverse;

use sha2::{Digest, Sha256};

use super::{LyricLine, Lyrics, Version};

/// One scoreable lyrics option.
#[derive(Clone, Debug)]
pub struct Candidate {
    pub lyrics: Lyrics,
    /// Seconds, theirs − ours, when the source says how long the recording
    /// it was made for is.
    pub duration_delta_s: Option<i64>,
    /// LRCLIB's exact-metadata `/get` answer: its own pick for this track.
    pub exact: bool,
    /// The provider's explicit flag for the recording it matched (Musixmatch
    /// reports one per recording; clean and explicit edits are separate).
    pub explicit: Option<bool>,
}

/// A version's identity: the provider's record id plus a fingerprint of its
/// timings (of the text, for unsynced lyrics). The fingerprint is what a
/// per-track timing offset is tied to: two records with the same timings
/// take the same offset, and an edited record with the same id does not.
pub fn version(provider: &str, id: String, lines: &[LyricLine], synced: bool) -> Version {
    let mut h = Sha256::new();
    h.update(lines.len().to_le_bytes());
    for line in lines {
        if synced {
            h.update(line.time_ms.map_or(u64::MAX, |t| t).to_le_bytes());
            for w in line.words.as_deref().unwrap_or_default() {
                h.update(w.time_ms.to_le_bytes());
            }
            h.update([0xff]);
        } else {
            h.update(line.text.as_bytes());
            h.update([0]);
        }
    }
    let digest = h.finalize();
    let fingerprint = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    Version {
        provider: provider.into(),
        id,
        fingerprint,
    }
}

/// 2 = word, 1 = line, 0 = plain.
pub fn granularity(ly: &Lyrics) -> u8 {
    if ly.word_synced {
        2
    } else if ly.synced {
        1
    } else {
        0
    }
}

/// Censored text: asterisk masking ("f**k" — a couple of stray asterisks
/// can be stylistic, three or more almost never are), or Musixmatch's
/// dash-cut profanity ("sh-", "wh-", "mother-"), which marks a muted word in
/// a clean edit. Dash cuts count only on profanity stems and never when the
/// next word starts over with the same letters, so a sung stutter ("I- I",
/// "b- b- baby", "Wh- what") or a hyphenated word never does.
pub fn is_censored(ly: &Lyrics) -> bool {
    let (stars, cuts) = ly
        .lines
        .iter()
        .map(|l| censor_marks(&l.text))
        .fold((0, 0), |(s, c), (ls, lc)| (s + ls, c + lc));
    stars >= 3 || cuts >= 2
}

/// One line's censoring marks: (asterisks, dash cuts on profanity stems that
/// are not stutters).
pub fn censor_marks(text: &str) -> (usize, usize) {
    const STEMS: [&str; 12] = [
        "sh", "wh", "mother", "motherf", "f", "fu", "b", "bi", "n", "ni", "p", "pu",
    ];
    let chars: Vec<char> = text.chars().collect();
    let mut cuts = 0;
    for (i, &c) in chars.iter().enumerate() {
        // A dash that ends a word and is followed by a space, punctuation or
        // the line's end.
        if c != '-' || i == 0 || !chars[i - 1].is_alphabetic() {
            continue;
        }
        if chars
            .get(i + 1)
            .is_some_and(|n| n.is_alphanumeric() || *n == '-')
        {
            continue;
        }
        let start = chars[..i]
            .iter()
            .rposition(|ch| !ch.is_alphabetic())
            .map_or(0, |p| p + 1);
        let stem: String = chars[start..i].iter().collect::<String>().to_lowercase();
        if !STEMS.contains(&stem.as_str()) {
            continue;
        }
        // A stutter, not a cut: the next word starts with the same letters.
        let next: String = chars[i + 1..]
            .iter()
            .skip_while(|ch| !ch.is_alphabetic())
            .take_while(|ch| ch.is_alphabetic())
            .collect::<String>()
            .to_lowercase();
        if !next.starts_with(&stem) {
            cuts += 1;
        }
    }
    (text.matches('*').count(), cuts)
}

/// Uncensored-profanity detection — the OTHER direction of the clean/explicit
/// mismatch: when the CLEAN edit is playing, a transcription of the explicit
/// original shows words that simply aren't in the audio (substitution edits
/// change whole words, so censoring detection sees nothing). Token-based on a
/// short unambiguous list; ≥2 hits avoids one-off transcription flukes.
pub fn contains_profanity(ly: &Lyrics) -> bool {
    ly.lines
        .iter()
        .map(|l| profane_hits(&l.text))
        .sum::<usize>()
        >= 2
}

/// Profane tokens in one line.
pub fn profane_hits(text: &str) -> usize {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|token| {
            let t = token.to_ascii_lowercase();
            t.starts_with("fuck")
                || t.starts_with("motherfuck")
                || t == "shit"
                || t.starts_with("bitch")
                || t.starts_with("nigga")
                || t == "pussy"
                || t == "cunt"
        })
        .count()
}

/// The text is not flagged as the other edit's: explicit → not censored;
/// clean → no profanity; and the provider didn't say it matched the other
/// edit. Absolute checks only — the relative evidence (some candidate has
/// the real profanity) lives in `score`.
pub fn text_ok(c: &Candidate, explicit: bool) -> bool {
    let words_ok = if explicit {
        !is_censored(&c.lyrics)
    } else {
        !contains_profanity(&c.lyrics)
    };
    words_ok && c.explicit.is_none_or(|e| e == explicit)
}

/// Confirmed for the playing edit: `text_ok`, and for an explicit track the
/// profanity is actually there (absence of censoring isn't enough — a
/// substitution-clean transcription looks perfectly uncensored).
pub fn text_confirmed(c: &Candidate, explicit: bool) -> bool {
    text_ok(c, explicit) && (!explicit || contains_profanity(&c.lyrics))
}

/// Timings that cannot be right for this recording. Returns a penalty.
///  - Anything timed past the track's end (with a little slack): the record
///    was made for a longer cut.
///  - Out-of-order or stacked stamps on more than a quarter of the lines,
///    or near-perfectly even spacing: fake or broken sync.
pub fn timing_penalty(ly: &Lyrics, duration_ms: u64) -> i32 {
    if !ly.synced {
        return 0;
    }
    let times: Vec<u64> = ly.lines.iter().filter_map(|l| l.time_ms).collect();
    if times.is_empty() {
        return -20;
    }
    let mut p = 0;
    let last = ly
        .lines
        .iter()
        .flat_map(|l| {
            let words = l
                .words
                .as_deref()
                .unwrap_or_default()
                .iter()
                .map(|w| w.time_ms);
            l.time_ms.into_iter().chain(l.end_ms).chain(words)
        })
        .max()
        .unwrap_or(0);
    if duration_ms > 0 && last > duration_ms + 1500 {
        p -= 30;
    }
    let inversions = times.windows(2).filter(|w| w[1] < w[0]).count();
    let stacked = ly
        .lines
        .windows(2)
        .filter(|w| {
            w[0].time_ms.is_some()
                && w[0].time_ms == w[1].time_ms
                && !w[0].text.trim().is_empty()
                && !w[1].text.trim().is_empty()
                && w[0].text != w[1].text
        })
        .count();
    if (inversions + stacked) * 4 > times.len() {
        p -= 20;
    }
    let mut distinct = times.clone();
    distinct.sort_unstable();
    distinct.dedup();
    let gaps: Vec<f64> = distinct.windows(2).map(|w| (w[1] - w[0]) as f64).collect();
    if gaps.len() >= 10 {
        let mean = gaps.iter().sum::<f64>() / gaps.len() as f64;
        let var = gaps.iter().map(|g| (g - mean).powi(2)).sum::<f64>() / gaps.len() as f64;
        if var.sqrt() < 0.08 * mean {
            p -= 20;
        }
    }
    p
}

/// Timed, non-empty lines as (time, normalized text) for alignment.
fn timed_text(ly: &Lyrics) -> Vec<(i64, String)> {
    ly.lines
        .iter()
        .filter_map(|l| {
            let t = l.time_ms? as i64;
            let norm: String = l
                .text
                .chars()
                .filter(|c| c.is_alphanumeric())
                .flat_map(char::to_lowercase)
                .collect();
            (!norm.is_empty()).then_some((t, norm))
        })
        .collect()
}

/// Align two timings by their line text (longest common subsequence) and
/// compare the matched lines' times: `(median shift ms, median deviation
/// from it ms, matched lines)`, or `None` when too little text matches to
/// say anything.
pub fn timing_shift(a: &[(i64, String)], b: &[(i64, String)]) -> Option<(i64, i64, usize)> {
    let (n, m) = (a.len(), b.len());
    if n == 0 || m == 0 {
        return None;
    }
    let mut dp = vec![0u16; (n + 1) * (m + 1)];
    let at = |i: usize, j: usize| i * (m + 1) + j;
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            dp[at(i, j)] = if a[i].1 == b[j].1 {
                dp[at(i + 1, j + 1)] + 1
            } else {
                dp[at(i + 1, j)].max(dp[at(i, j + 1)])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    let mut diffs = Vec::new();
    while i < n && j < m {
        if a[i].1 == b[j].1 {
            diffs.push(a[i].0 - b[j].0);
            i += 1;
            j += 1;
        } else if dp[at(i + 1, j)] >= dp[at(i, j + 1)] {
            i += 1;
        } else {
            j += 1;
        }
    }
    if diffs.len() < 5 || diffs.len() * 10 < 3 * n.min(m) {
        return None;
    }
    let median = |v: &mut Vec<i64>| {
        v.sort_unstable();
        v[v.len() / 2]
    };
    let shift = median(&mut diffs.clone());
    let spread = median(&mut diffs.iter().map(|d| (d - shift).abs()).collect());
    Some((shift, spread, diffs.len()))
}

/// Same timing basis: within 1.5 s and consistently so. Sub-second
/// differences between good records are what the per-track calibration is
/// for; a multi-second split means one of them was made for another cut.
const AGREE_SHIFT_MS: i64 = 1500;
const AGREE_SPREAD_MS: i64 = 1000;

/// Agreement of each candidate's timing with the other DISTINCT timings
/// (grouped by fingerprint, so copies never vote): +3 per agreeing timing
/// (at most +6); −8 for an outlier that disagrees with at least two
/// comparable timings and agrees with none. Unsynced candidates get 0.
pub fn consensus(cands: &[Candidate]) -> Vec<i32> {
    // One representative per fingerprint.
    let mut groups: Vec<(&str, Vec<(i64, String)>)> = Vec::new();
    for c in cands.iter().filter(|c| c.lyrics.synced) {
        let fp = c.lyrics.version.fingerprint.as_str();
        if !groups.iter().any(|(g, _)| *g == fp) {
            groups.push((fp, timed_text(&c.lyrics)));
        }
    }
    let mut verdict = vec![0i32; groups.len()];
    for (gi, (_, a)) in groups.iter().enumerate() {
        let (mut comparable, mut agree) = (0, 0);
        for (gj, (_, b)) in groups.iter().enumerate() {
            if gi == gj {
                continue;
            }
            if let Some((shift, spread, _)) = timing_shift(a, b) {
                comparable += 1;
                if shift.abs() <= AGREE_SHIFT_MS && spread <= AGREE_SPREAD_MS {
                    agree += 1;
                }
            }
        }
        verdict[gi] = if agree > 0 {
            3 * agree.min(2)
        } else if comparable >= 2 {
            -8
        } else {
            0
        };
    }
    cands
        .iter()
        .map(|c| {
            if !c.lyrics.synced {
                return 0;
            }
            let fp = c.lyrics.version.fingerprint.as_str();
            groups
                .iter()
                .position(|(g, _)| *g == fp)
                .map_or(0, |i| verdict[i])
        })
        .collect()
}

/// Candidate quality (see the module docs for the ladder). `any_profane`:
/// some candidate carries real profanity — for an explicit track,
/// candidates without it are then almost certainly transcriptions of the
/// substitution-clean edit (whole words replaced, invisible to censoring
/// detection). `duration_delta_s` here is the best fit any record with the
/// same timings claims (see `rank`).
fn score(
    c: &Candidate,
    duration_delta_s: Option<i64>,
    explicit: bool,
    any_profane: bool,
    duration_ms: u64,
    agreement: i32,
) -> i32 {
    let ly = &c.lyrics;
    let mut s = match granularity(ly) {
        2 => 30,
        1 => 18,
        _ => 0,
    };
    if explicit {
        if is_censored(ly) {
            s -= 18;
        } else {
            s += 12;
        }
        if contains_profanity(ly) {
            s += 4; // positive confirmation of the explicit transcription
        } else if any_profane {
            s -= 20; // someone has the real words; this one likely doesn't
        }
    } else if contains_profanity(ly) {
        s -= 16; // words that are not in the (clean) audio
    }
    if c.explicit.is_some_and(|e| e != explicit) {
        s -= 14; // the provider says it matched the other edit
    }
    // Clean edits, singles, remasters and live takes are different
    // recordings with different lengths; a big mismatch is actively
    // suspicious, not just unhelpful.
    s += match duration_delta_s.map(i64::abs) {
        Some(d) if d <= 2 => 8,
        Some(d) if d <= 4 => 5,
        Some(d) if d <= 10 => -4,
        Some(_) => -12,
        None => 0,
    };
    if ly.lines.len() >= 6 {
        s += 3;
    }
    s + timing_penalty(ly, duration_ms) + agreement
}

/// Numeric ids order numerically (LRCLIB record ids, Musixmatch
/// "commontrack:richsync" by commontrack), others after them by text.
fn id_key(id: &str) -> (u64, &str) {
    let lead = id.split(|c: char| !c.is_ascii_digit()).next().unwrap_or("");
    (lead.parse().unwrap_or(u64::MAX), id)
}

fn provider_rank(p: &str) -> u8 {
    match p {
        "musixmatch" => 0,
        "lrclib" => 1,
        _ => 2,
    }
}

/// All candidates, best first, with their scores. Deterministic: ties break
/// on finer granularity, the record's own duration fit (so among copies of
/// one timing the best-fitting copy represents it), provider (Musixmatch
/// first), the exact-metadata record, then the lower record id and the
/// fingerprint — never on the order the providers listed them in.
pub fn rank(cands: Vec<Candidate>, explicit: bool, duration_ms: u64) -> Vec<(i32, Candidate)> {
    let any_profane = cands.iter().any(|c| contains_profanity(&c.lyrics));
    let agreement = consensus(&cands);
    // Copies of one timing are scored on the best length any of them claims.
    let fit = |c: &Candidate| {
        cands
            .iter()
            .filter(|o| o.lyrics.version.fingerprint == c.lyrics.version.fingerprint)
            .filter_map(|o| o.duration_delta_s)
            .min_by_key(|d| d.abs())
    };
    let mut scored: Vec<(i32, Candidate)> = cands
        .iter()
        .zip(&agreement)
        .map(|(c, &a)| {
            (
                score(c, fit(c), explicit, any_profane, duration_ms, a),
                c.clone(),
            )
        })
        .collect();
    scored.sort_by(|(sa, a), (sb, b)| {
        let key = |s: &i32, c: &Candidate| {
            (
                Reverse(*s),
                Reverse(granularity(&c.lyrics)),
                c.duration_delta_s.map_or(i64::MAX, i64::abs),
                provider_rank(&c.lyrics.version.provider),
                !c.exact,
            )
        };
        key(sa, a)
            .cmp(&key(sb, b))
            .then_with(|| id_key(&a.lyrics.version.id).cmp(&id_key(&b.lyrics.version.id)))
            .then_with(|| {
                a.lyrics
                    .version
                    .fingerprint
                    .cmp(&b.lyrics.version.fingerprint)
            })
    });
    scored
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lyrics::{LyricWord, Version};

    fn line(time_ms: Option<u64>, text: &str) -> LyricLine {
        LyricLine {
            time_ms,
            text: text.into(),
            words: None,
            end_ms: None,
        }
    }

    fn lyrics(provider: &str, id: &str, lines: Vec<LyricLine>, word: bool) -> Lyrics {
        let synced = lines.iter().any(|l| l.time_ms.is_some());
        Lyrics {
            synced,
            word_synced: word,
            version: version(provider, id.into(), &lines, synced),
            lines,
            source: provider.into(),
            partial: false,
            legacy: false,
        }
    }

    fn texts(lines: &[&str]) -> Lyrics {
        lyrics(
            "lrclib",
            "1",
            lines.iter().map(|t| line(None, t)).collect(),
            false,
        )
    }

    /// A plausible timing: `n` lines of distinct text, irregularly spaced,
    /// starting at `start` ms, every time shifted by `shift` ms.
    fn timing(n: usize, start: u64, shift: i64) -> Vec<LyricLine> {
        (0..n)
            .map(|i| {
                let t = start + i as u64 * 3_100 + (i as u64 * 7 % 5) * 400;
                line(Some((t as i64 + shift) as u64), &format!("line number {i}"))
            })
            .collect()
    }

    fn cand(provider: &str, id: &str, lines: Vec<LyricLine>, dd: Option<i64>) -> Candidate {
        let word = provider == "musixmatch";
        let lines = if word {
            lines
                .into_iter()
                .map(|l| LyricLine {
                    words: Some(vec![LyricWord {
                        time_ms: l.time_ms.unwrap(),
                        text: l.text.clone(),
                    }]),
                    ..l
                })
                .collect()
        } else {
            lines
        };
        Candidate {
            lyrics: lyrics(provider, id, lines, word),
            duration_delta_s: dd,
            exact: false,
            explicit: None,
        }
    }

    #[test]
    fn dash_cut_profanity_is_censoring_but_stutters_and_hyphens_are_not() {
        // Musixmatch's clean-edit style, verified live (WAP, Rap God).
        assert!(is_censored(&texts(&[
            "There's some wh- in this house",
            "Talk yo' sh-, bite your lip"
        ])));
        assert!(is_censored(&texts(&[
            "break a mother- table",
            "this sh- ain't that hard"
        ])));
        // One cut alone is not enough, and ordinary dashes never count.
        assert!(!is_censored(&texts(&["this sh- ain't that hard", "ok"])));
        assert!(!is_censored(&texts(&[
            "I- I don't know",
            "rock-a-bye baby, uh-huh",
            "na-na-na, b-b-baby",
            "we're - here",
        ])));
        // Asterisks still count: three across the text.
        assert!(is_censored(&texts(&["f**k", "s*it"])));
        assert!(!is_censored(&texts(&["a * b"])));
    }

    #[test]
    fn spaced_stutters_are_not_cuts_but_real_cuts_beside_them_are() {
        // The next word starts over with the stem: a stutter, any case.
        for stutter in ["b- b- baby", "N- n- no", "Wh- wh- what"] {
            assert_eq!(censor_marks(stutter), (0, 0), "{stutter}");
        }
        let sung = texts(&["b- b- baby", "N- n- no", "Wh- wh- what"]);
        assert!(!is_censored(&sung));
        // So genuine explicit lyrics that stutter pass the explicit checks.
        let mut explicit = sung.clone();
        explicit.lines.push(line(None, "fuck that shit"));
        let c = Candidate {
            lyrics: explicit,
            duration_delta_s: Some(0),
            exact: false,
            explicit: None,
        };
        assert!(text_ok(&c, true) && text_confirmed(&c, true));
        // Real cuts still count: another word follows, or nothing does.
        assert_eq!(censor_marks("f- you"), (0, 1));
        assert_eq!(censor_marks("sh- happens"), (0, 1));
        assert_eq!(censor_marks("b- b- baby, f- you"), (0, 1));
        assert_eq!(censor_marks("talk yo' sh-"), (0, 1));
        assert!(is_censored(&texts(&["f- you", "sh- happens"])));
        assert!(is_censored(&texts(&[
            "b- b- baby, f- you",
            "Wh- wh- what? sh- happens"
        ])));
        // Masked words count as before.
        assert!(is_censored(&texts(&["f*** you", "b- b- baby"])));
    }

    #[test]
    fn fingerprints_follow_timings_not_text() {
        let a = version("lrclib", "1".into(), &timing(8, 1_000, 0), true);
        let mut retexted = timing(8, 1_000, 0);
        retexted[3].text = "different words".into();
        assert_eq!(
            a.fingerprint,
            version("lrclib", "2".into(), &retexted, true).fingerprint
        );
        let mut nudged = timing(8, 1_000, 0);
        nudged[5].time_ms = nudged[5].time_ms.map(|t| t + 10);
        assert_ne!(
            a.fingerprint,
            version("lrclib", "1".into(), &nudged, true).fingerprint
        );
        // Word timings are part of the timing.
        let mut worded = timing(8, 1_000, 0);
        worded[0].words = Some(vec![LyricWord {
            time_ms: 1_000,
            text: "x".into(),
        }]);
        assert_ne!(
            a.fingerprint,
            version("lrclib", "1".into(), &worded, true).fingerprint
        );
        // Unsynced lyrics are told apart by their text.
        let p = version("lrclib", "1".into(), &[line(None, "a")], false);
        assert_ne!(
            p.fingerprint,
            version("lrclib", "1".into(), &[line(None, "b")], false).fingerprint
        );
        // Persisted on the frontend across releases: the encoding is pinned.
        assert_eq!(a.fingerprint.len(), 16);
        assert_eq!(a.fingerprint, PINNED_FINGERPRINT);
    }
    const PINNED_FINGERPRINT: &str = "7b9e436108bda83a";

    #[test]
    fn timings_past_the_end_or_faked_are_penalized() {
        let ok = lyrics("lrclib", "1", timing(20, 5_000, 0), false);
        assert_eq!(timing_penalty(&ok, 200_000), 0);
        // The last line lands 10 s after a 60 s track: made for a longer cut.
        assert_eq!(timing_penalty(&ok, 60_000), -30);
        // Evenly spaced stamps: generated, not synced.
        let even: Vec<LyricLine> = (0..20)
            .map(|i| line(Some(i * 4_000), &format!("l{i}")))
            .collect();
        assert_eq!(
            timing_penalty(&lyrics("lrclib", "1", even, false), 200_000),
            -20
        );
        // Different lines stacked on one stamp.
        let stacked: Vec<LyricLine> = (0..12)
            .map(|i| line(Some((i / 2) * 5_000 + 1_000), &format!("l{i}")))
            .collect();
        assert_eq!(
            timing_penalty(&lyrics("lrclib", "1", stacked, false), 200_000),
            -20
        );
        // Unsynced text has no timing to judge.
        assert_eq!(timing_penalty(&texts(&["a", "b"]), 1_000), 0);
    }

    #[test]
    fn timing_shift_aligns_lines_by_text() {
        let a = timed_text(&lyrics("lrclib", "1", timing(12, 2_000, 0), false));
        let mut later = timing(12, 2_000, 2_000);
        later.insert(4, line(Some(15_000), "an ad-lib only one record has"));
        let b = timed_text(&lyrics("lrclib", "2", later, false));
        let (shift, spread, matched) = timing_shift(&b, &a).unwrap();
        assert_eq!((shift, spread, matched), (2_000, 0, 12));
        // Too little shared text says nothing.
        let other = timed_text(&texts(&[]));
        assert!(timing_shift(&a, &other).is_none());
    }

    #[test]
    fn consensus_counts_distinct_timings_never_copies() {
        // Five copies of a timing 3 s late, against two distinct timings that
        // agree with each other within calibration distance.
        let mut cands: Vec<Candidate> = (0..5)
            .map(|i| {
                cand(
                    "lrclib",
                    &format!("{}", 100 + i),
                    timing(20, 4_000, 3_000),
                    Some(0),
                )
            })
            .collect();
        cands.push(cand("lrclib", "7", timing(20, 4_000, 0), Some(0)));
        cands.push(cand("musixmatch", "9:1", timing(20, 4_000, 300), Some(1)));
        let agree = consensus(&cands);
        assert!(agree[..5].iter().all(|&a| a == -8), "{agree:?}");
        assert_eq!(&agree[5..], &[3, 3]);
        let ranked = rank(cands, false, 200_000);
        assert_eq!(ranked[0].1.lyrics.version.provider, "musixmatch");
        assert_eq!(
            ranked[1].1.lyrics.version.id, "7",
            "the agreeing line timing beats the copied outlier"
        );
    }

    #[test]
    fn the_provider_saying_other_edit_loses_to_the_matching_one() {
        let mut clean = cand("musixmatch", "1:1", timing(20, 4_000, 0), Some(0));
        clean.explicit = Some(false);
        let mut explicit = cand("musixmatch", "2:2", timing(20, 4_000, 0), Some(0));
        explicit.explicit = Some(true);
        let ranked = rank(vec![clean.clone(), explicit.clone()], true, 200_000);
        assert_eq!(ranked[0].1.lyrics.version.id, "2:2");
        assert!(!text_ok(&clean, true) && text_ok(&explicit, true));
        let ranked = rank(vec![explicit, clean], false, 200_000);
        assert_eq!(ranked[0].1.lyrics.version.id, "1:1");
    }

    #[test]
    fn copies_are_scored_on_their_best_claimed_length_and_ties_are_fixed() {
        // One timing under three ids and lengths, another with a mediocre fit.
        let a1 = cand("lrclib", "300", timing(20, 4_000, 0), Some(40));
        let a2 = cand("lrclib", "200", timing(20, 4_000, 0), Some(0));
        let a3 = cand("lrclib", "100", timing(20, 4_000, 0), None);
        let b = cand("lrclib", "50", timing(20, 4_000, 800), Some(7));
        let all = vec![a1, a2, a3, b];
        let ranked = rank(all.clone(), false, 200_000);
        let scores: Vec<i32> = ranked.iter().map(|(s, _)| *s).collect();
        assert_eq!(scores[0], scores[1], "copies share a score: {scores:?}");
        assert_eq!(scores[1], scores[2]);
        assert_eq!(
            ranked[0].1.lyrics.version.id, "200",
            "the best-fitting copy represents them"
        );
        assert_eq!(ranked[3].1.lyrics.version.id, "50");
        // Any input order gives the same ranking.
        for k in 0..all.len() {
            let mut rotated = all.clone();
            rotated.rotate_left(k);
            rotated.reverse();
            let ids: Vec<String> = rank(rotated, false, 200_000)
                .into_iter()
                .map(|(_, c)| c.lyrics.version.id)
                .collect();
            assert_eq!(ids, ["200", "300", "100", "50"]);
        }
    }

    fn fixture() -> Vec<serde_json::Value> {
        serde_json::from_str(include_str!("fixtures/candidates.json")).unwrap()
    }

    fn sample<'a>(fx: &'a [serde_json::Value], track: &str) -> &'a serde_json::Value {
        fx.iter().find(|s| s["track"] == track).unwrap()
    }

    fn best(
        s: &serde_json::Value,
        explicit: bool,
        filter: impl Fn(&Candidate) -> bool,
    ) -> Candidate {
        let cands = crate::lyrics::audit::fixture_candidates(s)
            .into_iter()
            .filter(filter)
            .collect();
        rank(cands, explicit, s["duration_ms"].as_u64().unwrap())
            .remove(0)
            .1
    }

    // Real candidates captured live on 2026-10-26 (timings and ids real, the
    // text replaced by hashes and markers — see `audit::compact_timing`).
    #[test]
    fn captured_candidates_rank_as_audited() {
        let fx = fixture();
        for s in &fx {
            let cands = crate::lyrics::audit::fixture_candidates(s);
            let ms = s["duration_ms"].as_u64().unwrap();
            for case in s["cases"].as_array().unwrap() {
                let explicit = case["explicit"].as_bool().unwrap();
                let top = rank(cands.clone(), explicit, ms).remove(0).1;
                assert_eq!(
                    top.lyrics.version.id,
                    case["best"].as_str().unwrap(),
                    "{} explicit={explicit}",
                    s["track"]
                );
                // Order independence on real data.
                let mut reversed = cands.clone();
                reversed.reverse();
                assert_eq!(
                    rank(reversed, explicit, ms).remove(0).1.lyrics.version,
                    top.lyrics.version
                );
            }
        }
    }

    #[test]
    fn captured_explicit_and_clean_edits_get_their_own_words() {
        let fx = fixture();
        // HUMBLE. and WAP: the explicit edit's own Musixmatch transcription,
        // not the clean one the matcher returns first.
        for track in ["HUMBLE.", "WAP (feat. Megan Thee Stallion)"] {
            let top = best(sample(&fx, track), true, |_| true);
            assert_eq!(top.lyrics.version.provider, "musixmatch", "{track}");
            assert_eq!(top.explicit, Some(true), "{track}");
            assert!(contains_profanity(&top.lyrics), "{track}");
        }
        // WAP clean: the clean edit's dash-cut transcription is right.
        let top = best(
            sample(&fx, "WAP (feat. Megan Thee Stallion)"),
            false,
            |_| true,
        );
        assert_eq!(top.explicit, Some(false));
        assert!(is_censored(&top.lyrics));
        // Rap God: Musixmatch's richsync is dash-censored even under the
        // explicit flag — the uncensored line timing wins.
        let top = best(sample(&fx, "Rap God"), true, |_| true);
        assert_eq!(top.lyrics.version.provider, "lrclib");
        assert!(contains_profanity(&top.lyrics));
        // God's Plan clean: the clean edit, not the explicit transcription.
        let top = best(sample(&fx, "God's Plan"), false, |_| true);
        assert!(!contains_profanity(&top.lyrics));
    }

    #[test]
    fn captured_badly_synced_records_lose() {
        let fx = fixture();
        // HUMBLE. clean: Musixmatch's richsync was made for a 184 s cut and
        // runs 7 s late against every distinct LRCLIB timing.
        let top = best(sample(&fx, "HUMBLE."), false, |_| true);
        assert_eq!(top.lyrics.version.provider, "lrclib");
        // Motion Sickness: the family 2.35 s late is never chosen, and ranks
        // last among the synced records.
        let s = sample(&fx, "Motion Sickness");
        let ranked = rank(
            crate::lyrics::audit::fixture_candidates(s),
            false,
            s["duration_ms"].as_u64().unwrap(),
        );
        let late = ["7351327", "9066173"];
        assert!(!late.contains(&ranked[0].1.lyrics.version.id.as_str()));
        let lrclib_synced: Vec<&str> = ranked
            .iter()
            .filter(|(_, c)| c.lyrics.synced && c.lyrics.version.provider == "lrclib")
            .map(|(_, c)| c.lyrics.version.id.as_str())
            .collect();
        assert!(
            late.contains(lrclib_synced.last().unwrap()),
            "{lrclib_synced:?}"
        );
    }

    #[test]
    fn version_ids_are_provider_records() {
        let v: Version = version(
            "musixmatch",
            "71023887:7895510".into(),
            &timing(3, 0, 0),
            true,
        );
        assert_eq!(id_key(&v.id), (71_023_887, "71023887:7895510"));
        assert_eq!(id_key("571579").0, 571_579);
        assert_eq!(id_key("").0, u64::MAX);
    }
}
