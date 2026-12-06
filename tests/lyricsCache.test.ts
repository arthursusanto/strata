import assert from "node:assert/strict";
import test from "node:test";
import {
  NEGATIVE_TTL_MS,
  clearLyricsCache,
  lyricsCacheGeneration,
  readLyricsCache,
  writeLyricsCache,
} from "../src/ui/lyricsCache.ts";

const found = { synced: true, word_synced: false, source: "test", lines: [{ time_ms: 0, text: "la", words: null }] };

test("an authoritative not-found expires after the negative TTL", () => {
  clearLyricsCache();
  writeLyricsCache("b", null, 0);
  assert.equal(readLyricsCache("b", NEGATIVE_TTL_MS - 1), null, "still a known miss");
  assert.equal(readLyricsCache("b", NEGATIVE_TTL_MS), undefined, "expired: fetch again");
  assert.equal(readLyricsCache("b", 0), undefined, "and evicted, not merely hidden");
});

test("lyrics found during a provider outage expire like a miss", () => {
  clearLyricsCache();
  const partial = { ...found, partial: true };
  writeLyricsCache("p", partial, 0);
  assert.equal(readLyricsCache("p", NEGATIVE_TTL_MS - 1), partial, "served for a while");
  assert.equal(readLyricsCache("p", NEGATIVE_TTL_MS), undefined, "then fetched again, to upgrade");
});

test("clearing the cache bumps the generation so in-flight results are dropped", () => {
  clearLyricsCache();
  const gen = lyricsCacheGeneration();
  writeLyricsCache("c", found, 0);
  clearLyricsCache();
  assert.notEqual(lyricsCacheGeneration(), gen);
  assert.equal(readLyricsCache("c", 0), undefined);
});
