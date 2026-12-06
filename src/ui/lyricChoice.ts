// The remembered lyrics choice per track — pure state transitions (no
// storage, no React; lyricOffset.ts persists and applies them).
//
// Per Spotify track id: the version shown last time, the user's timing
// offset (calibrated against THAT version's timings), and whether the
// version was picked by hand. The backend is asked for the remembered
// version again (`rememberedFor`); pinned (an offset or a hand pick) it comes
// back whenever it still exists. An offset is only ever applied to the
// timings it was made for: same fingerprint, or nothing.

import type { Lyrics, LyricsVersion, RememberedLyrics } from "../lib/types";

export type Choice = {
  /** The version shown last time (complete answers only). */
  v?: LyricsVersion;
  /** Manual timing offset (ms) for `v`'s timings. Without `v`: an offset
   *  from before versions existed, made against what the old pipeline
   *  showed — bound to that version once the backend names it (`legacy`). */
  o?: number;
  /** `v` was picked by hand. */
  m?: 1;
};
export type ChoiceMap = Record<string, Choice>;

/** What is on screen for a track: its version, and whether it is a
 *  stand-in (`partial`). */
export type Shown = { version?: LyricsVersion; partial: boolean };

/** A calibration made on a stand-in: for this session and the timings it
 *  was made on only, never stored (lyricOffset.ts keeps one). */
export type StandInOffset = { fingerprint?: string; o: number };

/** Offsets under 50 ms are noise: stored as none. */
const MIN_OFFSET_MS = 50;

const sameTimings = (a?: LyricsVersion, b?: LyricsVersion) =>
  !!a && !!b && a.fingerprint === b.fingerprint;

const ref = (v: LyricsVersion): LyricsVersion => ({ provider: v.provider, id: v.id, fingerprint: v.fingerprint });

function isVersion(v: unknown): v is LyricsVersion {
  const o = v as LyricsVersion | null;
  return !!o && typeof o.provider === "string" && typeof o.id === "string" && typeof o.fingerprint === "string";
}

/** Parse the stored map, folding in the pre-version offsets (`{id: ms}`):
 *  they become unbound offsets, waiting for the backend to name the version
 *  they were made against. Anything malformed is dropped. */
export function loadChoices(raw: string | null, legacy: string | null): ChoiceMap {
  const parse = (s: string | null): unknown => {
    try {
      return s ? JSON.parse(s) : null;
    } catch {
      return null;
    }
  };
  const map: ChoiceMap = {};
  const old = parse(legacy);
  if (old && typeof old === "object") {
    for (const [k, ms] of Object.entries(old as Record<string, unknown>)) {
      if (typeof ms === "number" && Number.isFinite(ms) && Math.abs(ms) >= MIN_OFFSET_MS) map[k] = { o: Math.round(ms) };
    }
  }
  const cur = parse(raw);
  if (cur && typeof cur === "object") {
    for (const [k, e] of Object.entries(cur as Record<string, Choice>)) {
      if (!e || typeof e !== "object") continue;
      const next: Choice = {};
      if (isVersion(e.v)) next.v = ref(e.v);
      if (typeof e.o === "number" && Number.isFinite(e.o)) next.o = e.o;
      if (e.m === 1 && next.v) next.m = 1;
      if (next.v || next.o != null) map[k] = next;
    }
  }
  return map;
}

/** The `remembered` argument for a lookup: the version, or for an unbound
 *  offset a request for the old pipeline's pick. */
export function rememberedFor(e: Choice | undefined): RememberedLyrics | undefined {
  if (e?.v) return { version: e.v, pinned: e.o != null || e.m === 1 };
  return e?.o != null ? { legacy: true } : undefined;
}

/** A stand-in: shown while a provider failed (`partial`), and not the
 *  remembered timings. */
export function isStandIn(e: Choice | undefined, shown: Shown | null): boolean {
  return !!shown?.partial && !sameTimings(e?.v, shown.version);
}

/** Whether calibrating what is shown stays for the session: a stand-in in
 *  place of a remembered version, which outlives the outage. With no version
 *  remembered there is nothing to keep, so it is stored like any other (else
 *  a track whose provider keeps failing could never be calibrated). */
export function calibratesForSession(e: Choice | undefined, shown: Shown | null): boolean {
  return isStandIn(e, shown) && !!e?.v;
}

/** Lyrics arrived for the track: the entry after them. A stand-in
 *  (`partial`) never changes anything; a complete answer becomes the
 *  remembered version. An unbound offset binds to the old pipeline's pick
 *  (`legacy`; pinned while it has the offset, like any calibrated version)
 *  and goes with any other answer; a version with
 *  other timings drops the offset and the hand pick (both were for the old
 *  timings). Returns `e` itself when nothing changes. */
export function noteShown(e: Choice | undefined, ly: Lyrics): Choice | undefined {
  const v = ly.version;
  if (!isVersion(v) || ly.partial) return e;
  if (!e) return { v: ref(v) };
  if (!e.v) return ly.legacy && e.o != null ? { v: ref(v), o: e.o } : { v: ref(v) };
  if (sameTimings(e.v, v)) {
    // Same timings under another record (an LRCLIB copy): follow the id so
    // the next lookup asks for one that exists.
    return e.v.id === v.id && e.v.provider === v.provider ? e : { ...e, v: ref(v) };
  }
  return { v: ref(v) };
}

/** The offset (ms) to apply to what is shown. A stand-in gets only the
 *  session's calibration of those very timings (`standIn`). */
export function offsetFor(e: Choice | undefined, shown: Shown | null, standIn?: StandInOffset | null): number {
  if (!shown) return 0;
  if (isStandIn(e, shown)) return standIn && standIn.fingerprint === shown.version?.fingerprint ? standIn.o : 0;
  if (e?.o == null) return 0;
  // Lyrics without an identity apply it as before versions existed.
  if (!shown.version) return e.o;
  return sameTimings(e.v, shown.version) ? e.o : 0;
}

/** The user calibrated what is shown to `ms`: the offset belongs to the
 *  shown timings from now on (they become the remembered version). A
 *  stand-in for a remembered version never touches the entry
 *  (`calibratesForSession`, `calibratedStandIn`). */
export function calibrated(e: Choice | undefined, shown: Shown | null, ms: number): Choice | undefined {
  if (calibratesForSession(e, shown)) return e;
  // A partial answer here is the remembered timings themselves (keep `v`),
  // or a stand-in with no version remembered (it becomes the remembered one).
  const keep = shown?.partial && e?.v;
  const v = shown?.version && isVersion(shown.version) && !keep ? ref(shown.version) : e?.v;
  const next: Choice = {};
  if (v) next.v = v;
  if (Math.abs(ms) >= MIN_OFFSET_MS) next.o = Math.round(ms);
  if (e?.m && sameTimings(e.v, v)) next.m = 1;
  return next.v || next.o != null ? next : undefined;
}

/** The user calibrated a stand-in to `ms`: kept for the session, for its
 *  timings only. */
export function calibratedStandIn(shown: Shown, ms: number): StandInOffset {
  return { fingerprint: shown.version?.fingerprint, o: Math.abs(ms) >= MIN_OFFSET_MS ? Math.round(ms) : 0 };
}

/** The user picked `v` by hand. The offset survives only for the same
 *  timings. */
export function picked(e: Choice | undefined, v: LyricsVersion): Choice {
  const next: Choice = { v: ref(v), m: 1 };
  if (e?.o != null && sameTimings(e.v, v)) next.o = e.o;
  return next;
}

/** Settings → "Reset timing adjustments": offsets go, and so does a version
 *  only an offset held (the ranking picks afresh — an offset from before
 *  versions binds the old pipeline's pick, which can run seconds off and
 *  would otherwise stay for good). Hand picks and plain choices stay. */
export function withoutOffset(e: Choice): Choice | undefined {
  if (e.o == null) return e;
  if (!e.m) return undefined;
  const rest = { ...e };
  delete rest.o;
  return rest;
}

/** Keep at most `cap` entries, dropping the oldest plain choices first (a
 *  re-pick costs nothing) and only then the oldest calibrated or hand-picked
 *  ones. Object key order is insertion order: writers re-insert. */
export function prune(map: ChoiceMap, cap: number): void {
  let excess = Object.keys(map).length - cap;
  for (const pass of [true, false]) {
    for (const k of Object.keys(map)) {
      if (excess <= 0) return;
      if (pass && (map[k].o != null || map[k].m)) continue;
      delete map[k];
      excess--;
    }
  }
}
