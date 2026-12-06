// B17: a pending keyboard seek is bound to the track it was aimed at and
// clamped to the duration; a track change before it fires drops it.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const short = (i, ms) => ({ id: `AuditShort${i}`, uri: `spotify:track:AuditShort${i}`, name: `Short ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: ms });

  // ArrowRight on the 3-minute song at 30s aims at 40s; Spotify moves on to
  // a 20-second song before the 300ms accumulator fires.
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await snapshot({ item: short(1, 20000), progress_ms: 2000 });
  await wait(500);
  assert.equal((await calls("seek")).length, 0, "no seek(40000) against the 20s song");

  // On the 20s song at 15s, ArrowRight clamps to its end.
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 15000 }));
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await wait(500);
  const seeks = await calls("seek");
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0].args.positionMs, 20000);

  // Local Next (optimistic swap) also retargets the effective track.
  await page.evaluate(() => window.audit.player.setState({ nextTrack: window.audit.tracks[3], nextTrackAt: performance.now() }));
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 5000 }));
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("button", { name: "Next" }).click();
  await wait(500);
  assert.equal((await calls("seek")).length, 0, "seek meant for the old song is dropped after Next");
  assert.equal((await calls("next_track")).length, 1);

  // Same with NO fresh hint (the common case): nothing swaps optimistically,
  // the shown track is still the old one, and the pending seek must still die.
  await page.evaluate(() => window.audit.player.setState({ nextTrack: null, nextTrackAt: 0, overrides: null }));
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 5000 }));
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowRight");
  await wait(500);
  assert.equal((await calls("seek")).length, 0, "pending seek dropped after a skip without a hint");
  assert.equal((await calls("next_track")).length, 1);
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await page.getByRole("button", { name: "Previous" }).click();
  await wait(500);
  // ArrowRight moved the shown position to 15 s, so Previous restarts the
  // song: exactly one seek, to 0 — the pending keyboard seek to 15 s is gone.
  const restart = await calls("seek");
  assert.deepEqual(restart.map((c) => c.args.positionMs), [0], "only the restart seek went out");
  assert.equal((await calls("previous_track")).length, 0);
}
