// A pause Spotify hasn't reported yet stays a pause: the optimistic state
// used to expire 2.5 s after the press whatever the server said, and a
// paused song's lyrics ran on until a snapshot caught up (owner, 2026-12-05).
export default async function ({ page, assert, snapshot, wait }) {
  const shownMs = () => page.evaluate(() => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow")));
  const lyricsMs = () => page.evaluate(() => window.audit.lyricsNow());
  await snapshot({ progress_ms: 30000, is_playing: true });
  await page.getByRole("button", { name: "Pause" }).click();
  await wait(200);
  const paused = await shownMs();
  const lyricsPaused = await lyricsMs();

  // Past the usual expiry, with the server still reporting the old state
  // (and saying so again on its heartbeat).
  await wait(2600);
  await snapshot({ progress_ms: 33000, is_playing: true });
  await wait(1000);
  await page.getByRole("button", { name: "Play" }).waitFor();
  assert.equal(await shownMs(), paused, "the position holds");
  assert.ok(Math.abs((await lyricsMs()) - lyricsPaused) < 50, "the lyric clock holds");

  // Reported: server truth takes over on the usual clock.
  await snapshot({ progress_ms: paused, is_playing: false });
  await wait(2700);
  assert.equal(await page.evaluate(() => window.audit.player.getState().overrides), null);
  await page.getByRole("button", { name: "Play" }).waitFor();

  // A pause Spotify never reports is given up on: the server's word stands.
  await snapshot({ progress_ms: 30000, is_playing: true });
  await page.getByRole("button", { name: "Pause" }).click();
  await page.getByRole("button", { name: "Pause" }).waitFor({ timeout: 12000 });
}
