import type { Lyrics, LyricsVersion, RememberedLyrics } from "../lib/types";

export type Choice = {
  v?: LyricsVersion;
  /** Timing offset (ms) for `v`'s timings. Without `v`: an offset from
   *  before versions existed, bound to that version once the backend names
   *  it (`legacy`). */
  o?: number;
  /** `v` was picked by hand. */
  m?: 1;
};
export type ChoiceMap = Record<string, Choice>;

export type Shown = { version?: LyricsVersion; partial: boolean };

export type StandInOffset = { fingerprint?: string; o: number };

const MIN_OFFSET_MS = 50;

const sameTimings = (a?: LyricsVersion, b?: LyricsVersion) =>
  !!a && !!b && a.fingerprint === b.fingerprint;

const ref = (v: LyricsVersion): LyricsVersion => ({ provider: v.provider, id: v.id, fingerprint: v.fingerprint });

function isVersion(v: unknown): v is LyricsVersion {
  const o = v as LyricsVersion | null;
  return !!o && typeof o.provider === "string" && typeof o.id === "string" && typeof o.fingerprint === "string";
}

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

export function rememberedFor(e: Choice | undefined): RememberedLyrics | undefined {
  if (e?.v) return { version: e.v, pinned: e.o != null || e.m === 1 };
  return e?.o != null ? { legacy: true } : undefined;
}

export function isStandIn(e: Choice | undefined, shown: Shown | null): boolean {
  return !!shown?.partial && !sameTimings(e?.v, shown.version);
}

/** With no version remembered the calibration is stored like any other, else
 *  a track whose provider keeps failing could never be calibrated. */
export function calibratesForSession(e: Choice | undefined, shown: Shown | null): boolean {
  return isStandIn(e, shown) && !!e?.v;
}

/** Returns `e` itself when nothing changes. */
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

export function offsetFor(e: Choice | undefined, shown: Shown | null, standIn?: StandInOffset | null): number {
  if (!shown) return 0;
  if (isStandIn(e, shown)) return standIn && standIn.fingerprint === shown.version?.fingerprint ? standIn.o : 0;
  if (e?.o == null) return 0;
  // Lyrics without an identity apply it as before versions existed.
  if (!shown.version) return e.o;
  return sameTimings(e.v, shown.version) ? e.o : 0;
}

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

export function calibratedStandIn(shown: Shown, ms: number): StandInOffset {
  return { fingerprint: shown.version?.fingerprint, o: Math.abs(ms) >= MIN_OFFSET_MS ? Math.round(ms) : 0 };
}

export function picked(e: Choice | undefined, v: LyricsVersion): Choice {
  const next: Choice = { v: ref(v), m: 1 };
  if (e?.o != null && sameTimings(e.v, v)) next.o = e.o;
  return next;
}

/** A version only an offset held goes too: an offset from before versions
 *  binds the old pipeline's pick, which can run seconds off and would
 *  otherwise stay for good. */
export function withoutOffset(e: Choice): Choice | undefined {
  if (e.o == null) return e;
  if (!e.m) return undefined;
  const rest = { ...e };
  delete rest.o;
  return rest;
}

/** Oldest first: object key order is insertion order, and writers re-insert. */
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
