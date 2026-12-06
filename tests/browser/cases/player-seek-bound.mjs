// A pending keyboard seek is bound to the track it was aimed at and clamped
// to the duration; a track change before it fires drops it.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const sent = (cmd) => page.waitForFunction((cmd) => window.audit.calls.some((c) => c.cmd === cmd), cmd);
  const ACCUMULATOR = 400; // a keyboard seek goes out 300 ms after the last key
  /** In one turn of the page: a Playwright click can take longer than the
   *  accumulator under load. */
  const keyThenClick = (button) =>
    page.evaluate((button) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
      document.querySelector(`button[aria-label="${button}"]`).click();
    }, button);
  const short = (i, ms) => ({ id: `AuditShort${i}`, uri: `spotify:track:AuditShort${i}`, name: `Short ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: ms });

  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await snapshot({ item: short(1, 20000), progress_ms: 2000 });
  await wait(ACCUMULATOR);
  assert.equal((await calls("seek")).length, 0, "no seek(40000) against the 20s song");

  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 15000 }));
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await sent("seek");
  const seeks = await calls("seek");
  assert.equal(seeks.length, 1);
  assert.equal(seeks[0].args.positionMs, 20000);

  await page.evaluate(() => window.audit.player.setState({ nextTrack: window.audit.tracks[3], nextTrackAt: performance.now() }));
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 5000 }));
  await clearCalls();
  await keyThenClick("Next");
  await wait(ACCUMULATOR);
  assert.equal((await calls("seek")).length, 0, "seek meant for the old song is dropped after Next");
  assert.equal((await calls("next_track")).length, 1);

  await page.evaluate(() => window.audit.player.setState({ nextTrack: null, nextTrackAt: 0, overrides: null }));
  await page.evaluate(() => window.audit.snapshot({ item: window.audit.player.getState().server.item, progress_ms: 5000 }));
  await clearCalls();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Control+ArrowRight");
  await wait(ACCUMULATOR);
  assert.equal((await calls("seek")).length, 0, "pending seek dropped after a skip without a hint");
  assert.equal((await calls("next_track")).length, 1);
  await clearCalls();
  await keyThenClick("Previous");
  await sent("seek");
  await wait(ACCUMULATOR);
  // ArrowRight moved the shown position to 15 s, so Previous restarts the
  // song.
  const restart = await calls("seek");
  assert.deepEqual(restart.map((c) => c.args.positionMs), [0], "only the restart seek went out");
  assert.equal((await calls("previous_track")).length, 0);
}
