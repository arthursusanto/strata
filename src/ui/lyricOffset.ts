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
const LEGACY_KEY = "strata.lyricOffsets";
const AUTO_KEY = "strata.lyricAutoOffset";
const CAP = 1000;

let auto = loadAuto();
let map: ChoiceMap | null = null;
let shown: (Shown & { key: string }) | null = null;
let standIn: (StandInOffset & { key: string }) | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

function loadAuto(): number {
  // Number(null) is 0, which would silently replace the 120ms default.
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
  }
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 2000);
}

/** The lyric clock sleeps while paused and settled and wakes on player-store
 *  changes only, so it is told when the applied offsets change. */
const offsetListeners = new Set<() => void>();

export function onOffsetChange(fn: () => void): () => void {
  offsetListeners.add(fn);
  return () => {
    offsetListeners.delete(fn);
  };
}

const notifyOffsets = () => offsetListeners.forEach((fn) => fn());

/** Re-inserted so the key moves to the end: `prune` reads key order as age. */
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

/** The auto EMA is a property of this machine's network, not the account. */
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
  }
}

/** The lyrics cache goes too: it holds those versions, and showing one again
 *  would remember it anew. */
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

export function noteStaleness(ms: number): void {
  auto = auto * 0.9 + Math.min(Math.max(ms, 0), 1000) * 0.1;
  scheduleSave();
}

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

export function rememberedVersion(trackKey: string): RememberedLyrics | undefined {
  return rememberedFor(ensureMap()[trackKey]);
}

export function pickVersion(trackKey: string, version: LyricsVersion): void {
  put(trackKey, picked(ensureMap()[trackKey], version));
}

export function currentLyricOffset(trackKey: string | null): number {
  return auto + (trackKey ? trackOffset(trackKey) : 0);
}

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

export function adjustTrackOffset(trackKey: string, deltaMs: number): number {
  setOffset(trackKey, trackOffset(trackKey) + deltaMs);
  return trackOffset(trackKey);
}

/** `rawPositionMs` is the unoffset interpolated position. */
export function calibrateToLine(trackKey: string, lineMs: number, rawPositionMs: number): number {
  setOffset(trackKey, lineMs - rawPositionMs - auto);
  return trackOffset(trackKey);
}
