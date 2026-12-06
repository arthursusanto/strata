// Lyric timing calibration. Two layers, summed into the lyrics clock:
//
//  AUTO — a slow EMA of the sync loop's measured snapshot staleness
//  (~poll RTT/2): the whole pipeline runs the lyric clock LATE by roughly
//  this much, consistently, so it's corrected for every track. Persisted so
//  boot starts from last session's estimate.
//
//  PER-TRACK — the user's manual calibration for tracks whose source timing
//  is just wrong (sometimes by many seconds). Ctrl+click a line = "this is
//  what's being sung right now"; ctrl+scroll trims by 0.1s. Keyed by the
//  EXACT track id (a remaster or single edit is a different id — deliberate)
//  and tied to the lyrics VERSION it was made against, remembered with it
//  (lyricChoice.ts): the same version is asked for on the next listen, and an
//  offset never applies to other timings. A calibration of a stand-in (lyrics
//  shown while a provider failed) is kept for the session only, for those
//  timings. Account-private (listening history): cleared on logout.

import type { Lyrics, LyricsVersion, RememberedLyrics } from "../lib/types";
import { clearLyricsCache } from "./lyricsCache";
import {
  calibrated,
  calibratedStandIn,
  calibratesForSession,
  loadChoices,
  noteShown,
  offsetFor,
  picked,
  prune,
  rememberedFor,
  withoutOffset,
  type Choice,
  type ChoiceMap,
  type Shown,
  type StandInOffset,
} from "./lyricChoice";

const CHOICE_KEY = "strata.lyricChoice";
/** The pre-version `{id: ms}` offsets, folded into the choices once. */
const LEGACY_KEY = "strata.lyricOffsets";
const AUTO_KEY = "strata.lyricAutoOffset";
const CAP = 1000;

let auto = loadAuto();
let map: ChoiceMap | null = null;
/** The lyrics on screen, and the track they belong to. */
let shown: (Shown & { key: string }) | null = null;
/** A calibration of the stand-in on screen: never stored, and gone once
 *  other lyrics show. */
let standIn: (StandInOffset & { key: string }) | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function loadAuto(): number {
  // Number(null) is 0, which used to silently replace the 120ms default.
  const raw = localStorage.getItem(AUTO_KEY);
  const v = raw == null ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 1000 ? v : 120;
}

function ensureMap(): ChoiceMap {
  if (map) return map;
  try {
    const legacy = localStorage.getItem(LEGACY_KEY);
    map = loadChoices(localStorage.getItem(CHOICE_KEY), legacy);
    if (legacy != null) {
      localStorage.setItem(CHOICE_KEY, JSON.stringify(map));
      localStorage.removeItem(LEGACY_KEY);
    }
  } catch {
    map ??= {};
  }
  return map;
}

function saveNow(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  try {
    if (map) localStorage.setItem(CHOICE_KEY, JSON.stringify(map));
    localStorage.setItem(AUTO_KEY, String(Math.round(auto)));
  } catch {
    /* best-effort */
  }
}

/** The latency estimate moves on every poll: its writes are batched. */
function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 2000);
}

/** Who to tell when the applied per-track offsets may have changed: the
 *  lyric clock (player.ts) sleeps while paused and settled, and wakes on
 *  player-store changes only — without this a calibration made while paused
 *  moved the highlight only on the next playback heartbeat. */
const offsetListeners = new Set<() => void>();

export function onOffsetChange(fn: () => void): () => void {
  offsetListeners.add(fn);
  return () => {
    offsetListeners.delete(fn);
  };
}

const notifyOffsets = () => offsetListeners.forEach((fn) => fn());

/** Store a track's entry. Re-inserted so the key moves to the end: object
 *  string-key order is insertion order, which `prune` reads as age. */
function put(trackKey: string, e: Choice | undefined): void {
  const m = ensureMap();
  delete m[trackKey];
  if (e) m[trackKey] = e;
  prune(m, CAP);
  // Now, not batched: nothing saves on quit, and a pick or calibration
  // made just before it would be lost.
  saveNow();
  notifyOffsets();
}

const shownFor = (trackKey: string): Shown | null => (shown?.key === trackKey ? shown : null);

/** Logout / account change: the remembered choices and calibrations are
 *  listening history. The auto EMA is a property of this machine's network,
 *  not the account. */
export function clearLyricChoices(): void {
  map = {};
  shown = null;
  standIn = null;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  try {
    localStorage.removeItem(CHOICE_KEY);
    localStorage.removeItem(LEGACY_KEY);
    localStorage.setItem(AUTO_KEY, String(Math.round(auto)));
  } catch {
    /* best-effort */
  }
}

/** Settings → "Reset timing adjustments": every per-track offset goes, with
 *  the versions only an offset held (`withoutOffset`). The lyrics cache goes
 *  too: it holds those versions, and showing one again would remember it
 *  anew, so the ranking would never pick afresh. */
export function clearLyricOffsets(): void {
  standIn = null;
  clearLyricsCache();
  const m = ensureMap();
  for (const k of Object.keys(m)) {
    const next = withoutOffset(m[k]);
    if (next) m[k] = next;
    else delete m[k];
  }
  saveNow();
  notifyOffsets();
}

/** Feed one snapshot-staleness sample (ms) from the sync loop. */
export function noteStaleness(ms: number): void {
  auto = auto * 0.9 + Math.min(Math.max(ms, 0), 1000) * 0.1;
  scheduleSave();
}

/** Lyrics are now on screen for the track (`null`: none). A complete answer
 *  is remembered as the track's version; a stand-in is shown, not
 *  remembered. The lyric clock is told when the offset in effect changes
 *  (a remembered offset applying again, say) — paused, it would not see it. */
export function noteLyricsShown(trackKey: string, ly: Lyrics | null): void {
  const before = trackOffset(trackKey);
  if (!ly) {
    if (shown?.key === trackKey) shown = null;
  } else {
    shown = { key: trackKey, version: ly.version, partial: !!ly.partial };
    const e = ensureMap()[trackKey];
    const next = noteShown(e, ly);
    if (next !== e) put(trackKey, next);
  }
  if (standIn && (standIn.key !== shown?.key || standIn.fingerprint !== shown?.version?.fingerprint)) standIn = null;
  if (trackOffset(trackKey) !== before) notifyOffsets();
}

/** The `remembered` argument for the track's next lyrics lookup. */
export function rememberedVersion(trackKey: string): RememberedLyrics | undefined {
  return rememberedFor(ensureMap()[trackKey]);
}

/** The user picked a version by hand (a strong preference: pinned). */
export function pickVersion(trackKey: string, version: LyricsVersion): void {
  put(trackKey, picked(ensureMap()[trackKey], version));
}

/** Total correction the lyrics clock should add for this track. */
export function currentLyricOffset(trackKey: string | null): number {
  return auto + (trackKey ? trackOffset(trackKey) : 0);
}

/** The user-set per-track part alone, as applied to the lyrics on screen
 *  (what the flash chip shows). */
export function trackOffset(trackKey: string): number {
  return offsetFor(ensureMap()[trackKey], shownFor(trackKey), standIn?.key === trackKey ? standIn : null);
}

function setOffset(trackKey: string, ms: number): void {
  const e = ensureMap()[trackKey];
  const s = shownFor(trackKey);
  if (s && calibratesForSession(e, s)) {
    standIn = { key: trackKey, ...calibratedStandIn(s, ms) };
    notifyOffsets();
    return;
  }
  put(trackKey, calibrated(e, s, ms));
}

/** Ctrl+scroll trim. Returns the new per-track offset. */
export function adjustTrackOffset(trackKey: string, deltaMs: number): number {
  setOffset(trackKey, trackOffset(trackKey) + deltaMs);
  return trackOffset(trackKey);
}

/** Ctrl+click: "line at `lineMs` is being sung right now". `rawPositionMs`
 *  is the UNOFFSET interpolated position. Returns the new per-track offset. */
export function calibrateToLine(trackKey: string, lineMs: number, rawPositionMs: number): number {
  setOffset(trackKey, lineMs - rawPositionMs - auto);
  return trackOffset(trackKey);
}
