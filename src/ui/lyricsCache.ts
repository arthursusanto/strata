import type { Lyrics } from "../lib/types";

export const NEGATIVE_TTL_MS = 10 * 60_000;
const CAP = 150;

type Entry = { lyrics: Lyrics | null; at: number };

const cache = new Map<string, Entry>();
/** Bumped by `clearLyricsCache()`: a fetch that started under an older
 *  generation must not write its (previous account's) result back. */
let generation = 0;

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
