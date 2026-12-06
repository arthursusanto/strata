import assert from "node:assert/strict";
import test from "node:test";
import {
  calibrated,
  calibratedStandIn,
  calibratesForSession,
  isStandIn,
  loadChoices,
  noteShown,
  offsetFor,
  picked,
  prune,
  rememberedFor,
  withoutOffset,
  type Choice,
  type ChoiceMap,
} from "../src/ui/lyricChoice.ts";
import type { Lyrics, LyricsVersion } from "../src/lib/types.ts";

const A: LyricsVersion = { provider: "lrclib", id: "42", fingerprint: "aaaaaaaaaaaaaaaa" };
const A_COPY: LyricsVersion = { provider: "lrclib", id: "99", fingerprint: "aaaaaaaaaaaaaaaa" };
const B: LyricsVersion = { provider: "musixmatch", id: "7:55", fingerprint: "bbbbbbbbbbbbbbbb" };

const lyrics = (version: LyricsVersion, partial = false, legacy = false): Lyrics => ({
  synced: true,
  word_synced: false,
  source: version.provider,
  partial,
  legacy,
  version,
  lines: [{ time_ms: 1000, text: "la", words: null }],
});
const shown = (version: LyricsVersion | undefined, partial = false) => ({ version, partial });

test("the first complete answer is remembered, unpinned", () => {
  const e = noteShown(undefined, lyrics(A));
  assert.deepEqual(e, { v: A });
  assert.deepEqual(rememberedFor(e), { version: A, pinned: false });
  assert.equal(rememberedFor(undefined), undefined);
});

test("a stand-in (partial) never changes the memory", () => {
  const e: Choice = { v: A, o: 400 };
  assert.equal(noteShown(e, lyrics(B, true)), e);
  assert.equal(noteShown(undefined, lyrics(B, true)), undefined);
  // …and an offset never applies to it.
  assert.equal(offsetFor(e, shown(B, true)), 0);
});

test("an offset pins the version and applies only to its timings", () => {
  const e = calibrated({ v: A }, shown(A), 420);
  assert.deepEqual(e, { v: A, o: 420 });
  assert.deepEqual(rememberedFor(e), { version: A, pinned: true });
  assert.equal(offsetFor(e, shown(A)), 420);
  assert.equal(offsetFor(e, shown(A_COPY)), 420, "a copy has the same timings");
  assert.equal(offsetFor(e, shown(B)), 0, "never applied to other timings");
  assert.equal(offsetFor(e, null), 0);
});

test("a version with other timings replaces the memory and drops the offset and hand pick", () => {
  const e: Choice = { v: A, o: 420, m: 1 };
  assert.deepEqual(noteShown(e, lyrics(B)), { v: B });
  // Same timings under another id: follow the id, keep the offset.
  assert.deepEqual(noteShown(e, lyrics(A_COPY)), { v: A_COPY, o: 420, m: 1 });
  // Unchanged: the same object (no write).
  assert.equal(noteShown(e, lyrics(A)), e);
});

test("legacy {id: ms} offsets bind, pinned by the offset, to the old pipeline's pick only", () => {
  const map = loadChoices(null, JSON.stringify({ t1: 300, t2: 20, t3: "x", t4: -1200.4 }));
  assert.deepEqual(map, { t1: { o: 300 }, t4: { o: -1200 } }, "noise and junk dropped");
  // The lookup asks the backend for the version the old pipeline shows.
  assert.deepEqual(rememberedFor(map.t1), { legacy: true });
  // Unbound, the offset applies to no version at all (and to no stand-in).
  assert.equal(offsetFor(map.t1, shown(A)), 0);
  assert.equal(offsetFor(map.t1, shown(A, true)), 0);
  // The old pick arrives (`legacy`): bound to it with the offset, which pins
  // it (no hand pick: the user never made one).
  const bound = noteShown(map.t1, lyrics(A, false, true));
  assert.deepEqual(bound, { v: A, o: 300 });
  assert.deepEqual(rememberedFor(bound), { version: A, pinned: true });
  assert.equal(offsetFor(bound, shown(A)), 300);
  assert.equal(offsetFor(bound, shown(B)), 0, "never applied to another version");
  // Reset timing adjustments forgets it with the offset: the ranking picks
  // afresh (the old pick can run seconds off).
  assert.equal(withoutOffset(bound!), undefined);
  assert.equal(rememberedFor(withoutOffset(bound!)), undefined);
});

test("a legacy offset is dropped when the old pipeline has nothing timed", () => {
  const e: Choice = { o: -7000 };
  // A complete answer that is not the old pick: the new ranking's choice.
  assert.deepEqual(noteShown(e, lyrics(B)), { v: B });
  assert.equal(offsetFor(noteShown(e, lyrics(B)), shown(B)), 0);
});

test("a legacy offset waits out an outage: a stand-in never binds it or gets it", () => {
  const e: Choice = { o: -7000 };
  assert.equal(noteShown(e, lyrics(B, true)), e, "left unbound and untouched");
  // Even when the stand-in happens to be flagged (it can't be: partial answers never are).
  assert.equal(noteShown(e, lyrics(A, true, true)), e);
  assert.equal(offsetFor(e, shown(B, true)), 0);
  assert.deepEqual(rememberedFor(e), { legacy: true }, "asked for again next time");
});

test("switching away from a bound legacy pick follows the normal rules", () => {
  const bound: Choice = { v: A, o: -7000, m: 1 };
  assert.deepEqual(picked(bound, B), { v: B, m: 1 }, "the offset was for A's timings");
  assert.deepEqual(picked({ o: -7000 }, B), { v: B, m: 1 }, "an unbound offset goes too");
});

test("stored choices load; malformed entries are dropped; current wins over legacy", () => {
  const raw = JSON.stringify({
    t1: { v: A, o: 250, m: 1 },
    t2: { v: { provider: "lrclib" }, o: 100 },
    t3: { m: 1 },
    t4: "junk",
  });
  const map = loadChoices(raw, JSON.stringify({ t1: 999, t5: 500 }));
  assert.deepEqual(map, { t1: { v: A, o: 250, m: 1 }, t2: { o: 100 }, t5: { o: 500 } });
  assert.deepEqual(loadChoices("{not json", null), {});
});

test("lyrics without an identity keep the pre-version behavior", () => {
  const e = calibrated(undefined, shown(undefined), -300);
  assert.deepEqual(e, { o: -300 });
  assert.equal(offsetFor(e, shown(undefined)), -300);
  const noVersion = { ...lyrics(A), version: undefined } as unknown as Lyrics;
  assert.equal(noteShown(e, noVersion), e);
});

test("calibrating binds the offset to what is shown; tiny offsets are none", () => {
  assert.deepEqual(calibrated({ v: A }, shown(B), 120), { v: B, o: 120 });
  assert.deepEqual(calibrated({ v: A, o: 500, m: 1 }, shown(A), 30), { v: A, m: 1 });
  assert.equal(calibrated(undefined, null, 10), undefined);
});

test("calibrating a stand-in never touches the remembered pick", () => {
  const e: Choice = { v: A, o: 300, m: 1 };
  const standIn = shown(B, true);
  assert.equal(isStandIn(e, standIn), true);
  assert.equal(calibrated(e, standIn, 100), e, "the hand pick and its +300 stay");
  assert.deepEqual(rememberedFor(e), { version: A, pinned: true });
  // The calibration lives for the session, for the stand-in's timings only.
  const session = calibratedStandIn(standIn, 100);
  assert.deepEqual(session, { fingerprint: B.fingerprint, o: 100 });
  assert.equal(offsetFor(e, standIn, session), 100);
  assert.equal(offsetFor(e, shown(A), session), 300, "the remembered timings keep their own");
  const C: LyricsVersion = { provider: "lrclib", id: "77", fingerprint: "cccccccccccccccc" };
  assert.equal(offsetFor(e, shown(C, true), session), 0, "another stand-in never gets it");
  assert.equal(calibratedStandIn(standIn, 30).o, 0, "tiny offsets are none");
  // With no version remembered there's nothing to keep: the calibration is
  // stored, bound to the stand-in's timings (else a track whose provider
  // keeps failing could never be calibrated). An unbound legacy offset that
  // wasn't applied gives way to what the user just calibrated.
  assert.equal(calibratesForSession(undefined, standIn), false);
  assert.deepEqual(calibrated(undefined, standIn, 100), { v: B, o: 100 });
  assert.deepEqual(calibrated({ o: -7000 }, standIn, 100), { v: B, o: 100 });
  assert.equal(offsetFor({ v: B, o: 100 }, standIn), 100, "and applies to it from then on");
});

test("a partial answer with the remembered timings is no stand-in", () => {
  // The remembered line timing came back while Musixmatch was down.
  const e: Choice = { v: A, o: 300 };
  assert.equal(isStandIn(e, shown(A, true)), false);
  assert.equal(offsetFor(e, shown(A, true)), 300);
  // Calibrating it recalibrates the remembered version (the id stays).
  assert.deepEqual(calibrated(e, shown(A_COPY, true), 500), { v: A, o: 500 });
});

test("a hand pick is pinned and keeps the offset only for the same timings", () => {
  assert.deepEqual(picked({ v: A, o: 300 }, B), { v: B, m: 1 });
  assert.deepEqual(picked({ v: A, o: 300 }, A_COPY), { v: A_COPY, m: 1, o: 300 });
  assert.deepEqual(rememberedFor(picked(undefined, B)), { version: B, pinned: true });
});

test("resetting timing adjustments keeps hand picks and plain choices, not versions an offset held", () => {
  assert.deepEqual(withoutOffset({ v: A, o: 300, m: 1 }), { v: A, m: 1 });
  assert.deepEqual(withoutOffset({ v: A, m: 1 }), { v: A, m: 1 });
  assert.deepEqual(withoutOffset({ v: A }), { v: A });
  assert.equal(withoutOffset({ v: A, o: 300 }), undefined);
  assert.equal(withoutOffset({ o: 300 }), undefined);
});

test("the cap drops plain choices before calibrated or picked ones, oldest first", () => {
  const map: ChoiceMap = {
    old1: { v: A, o: 100 },
    old2: { v: A },
    old3: { v: B, m: 1 },
    new1: { v: B },
    new2: { v: A },
  };
  prune(map, 3);
  assert.deepEqual(Object.keys(map), ["old1", "old3", "new2"]);
  // Then the oldest of the rest: the plain one first, then old1.
  prune(map, 1);
  assert.deepEqual(Object.keys(map), ["old3"]);
});
