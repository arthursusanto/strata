// In-memory lyrics cache (one entry per track key). Found lyrics stay for
// the session; an authoritative "no lyrics", and lyrics found while a
// provider was failing (`partial`: e.g. line timings while Musixmatch's word
// timings were unreachable), are remembered only for a while, so an outage
// can't pin a song to less than the best answer until restart. Transient
// failures are never cached (the hook retries).

import type { Lyrics } from "../lib/types";

export const NEGATIVE_TTL_MS = 10 * 60_000;
// Hours-long sessions: keep the cache bounded (Map order = insertion).
const CAP = 150;

type Entry = { lyrics: Lyrics | null; at: number };

const cache = new Map<string, Entry>();
/** Bumped by `clearLyricsCache()`: a fetch that started under an older
 *  generation must not write its (previous account's) result back. */
let generation = 0;

/** `undefined` = miss (never fetched, or the negative entry expired). */
export function readLyricsCache(key: string, now = Date.now()): Lyrics | null | undefined {
  const e = cache.get(key);
  if (!e) return undefined;
  if ((e.lyrics === null || e.lyrics.partial) && now - e.at >= NEGATIVE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return e.lyrics;
}

export function writeLyricsCache(key: string, lyrics: Lyrics | null, now = Date.now()): void {
  cache.delete(key);
  cache.set(key, { lyrics, at: now });
  if (cache.size > CAP) cache.delete(cache.keys().next().value!);
}

export function lyricsCacheGeneration(): number {
  return generation;
}

export function clearLyricsCache(): void {
  cache.clear();
  generation++;
}
