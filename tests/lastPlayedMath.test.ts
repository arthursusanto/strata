import assert from "node:assert/strict";
import test from "node:test";
import { DJ_CONTEXT } from "../src/lib/playerMath.ts";
import { reviveContext, reviveOutcome, revivePositionMs } from "../src/ui/lastPlayedMath.ts";

test("a revive restarts the track in its album, playlist or Liked Songs", () => {
  for (const uri of ["spotify:album:A1", "spotify:playlist:P1", "spotify:user:me:collection"]) {
    assert.equal(reviveContext(uri, DJ_CONTEXT), uri);
  }
});

test("a revive never starts the DJ, and an artist or no context means the track's album", () => {
  assert.equal(reviveContext(DJ_CONTEXT, DJ_CONTEXT), null);
  assert.equal(reviveContext("spotify:artist:X", DJ_CONTEXT), null);
  assert.equal(reviveContext(null, DJ_CONTEXT), null);
});

test("a revive starts where the track left off, in whole ms, but never on its tail", () => {
  assert.equal(revivePositionMs(61718.2, 200_000), 61718, "whole ms: a fraction fails the start");
  assert.equal(revivePositionMs(3000, 200_000), undefined, "its opening: from the top");
  // The song that just ended (the one before the DJ started talking).
  assert.equal(revivePositionMs(195_000, 200_000), undefined, "its last seconds: from the top");
  assert.equal(revivePositionMs(189_000, 200_000), 189_000);
});

test("a woken device counts as resumed only once the remembered session plays", () => {
  const T = "spotify:track:T";
  const ALBUM = "spotify:album:A";
  const at = (is_playing: boolean, item: string | null, context: string | null) => ({
    is_playing,
    item: item ? ({ uri: item } as never) : null,
    context: context ? { uri: context, type: null } : null,
  });
  assert.equal(reviveOutcome(null, T, ALBUM), "none");
  assert.equal(reviveOutcome(at(true, T, ALBUM), T, ALBUM), "resumed");
  // The session's context, on a later track, is still the session.
  assert.equal(reviveOutcome(at(true, "spotify:track:Next", ALBUM), T, ALBUM), "resumed");
  // The DJ talking between songs: its context, no track.
  assert.equal(reviveOutcome(at(true, null, DJ_CONTEXT), T, DJ_CONTEXT), "resumed");
  assert.equal(reviveOutcome(at(false, T, ALBUM), T, ALBUM), "loaded");
  assert.equal(reviveOutcome(at(false, null, DJ_CONTEXT), T, DJ_CONTEXT), "loaded");
  // Spotify picked something else: the DJ, or other music.
  assert.equal(reviveOutcome(at(true, null, DJ_CONTEXT), T, ALBUM), "other");
  assert.equal(reviveOutcome(at(true, "spotify:track:X", "spotify:album:B"), T, ALBUM), "other");
  // Other content, paused, or an empty client: nothing yet.
  assert.equal(reviveOutcome(at(false, "spotify:track:X", "spotify:album:B"), T, ALBUM), "none");
  assert.equal(reviveOutcome(at(false, null, null), T, null), "none");
});
