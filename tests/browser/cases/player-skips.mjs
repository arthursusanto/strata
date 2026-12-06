// Skips and the next-track hint (bug squash 2026-10-29): a quick second Next
// never flashes back to the song skipped from; a held Ctrl+→ skips once, not
// once per auto-repeat; shuffle drops a hint it made stale; and a degraded
// first snapshot of a track doesn't outlive the complete one.
export default async function ({ page, assert, snapshot, calls, clearCalls, wait }) {
  const title = () => page.locator(".art-col__title, .rest-hero__title, .art-portrait__title").first().textContent();
  const next = page.getByRole("button", { name: "Next" });
  await page.waitForFunction(() => window.audit.player.getState().nextTrack !== null);
  await snapshot({ is_playing: true });

  // Two quick Nexts before the first one's snapshot lands: the first shows
  // its queued track, the second (no hint left) keeps it on screen.
  await next.click();
  await wait(60);
  assert.equal(await title(), "Synthetic Song 1");
  await next.click();
  await wait(60);
  assert.equal(await title(), "Synthetic Song 1", "no flash back to the song skipped from");
  assert.equal((await calls("next_track")).length, 2);
  await snapshot({ is_playing: true, item: await page.evaluate(() => window.audit.tracks[2]) });
  assert.equal(await title(), "Synthetic Song 2");

  // A held Ctrl+→: one skip (Playwright marks the repeats `repeat`).
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await snapshot({ is_playing: true, item: await page.evaluate(() => window.audit.tracks[0]) });
  await page.locator("body").click({ position: { x: 5, y: 500 } });
  await clearCalls();
  await page.keyboard.down("Control");
  for (let i = 0; i < 10; i++) {
    await page.keyboard.down("ArrowRight");
    await wait(30);
  }
  await page.keyboard.up("ArrowRight");
  await page.keyboard.up("Control");
  await wait(200);
  assert.equal((await calls("next_track")).length, 1, "one skip per press");

  // Shuffle reorders the queue: Next doesn't show the old head.
  await page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await snapshot({ is_playing: true, item: await page.evaluate(() => window.audit.tracks[5]) });
  await page.waitForFunction(() => window.audit.player.getState().nextTrack !== null);
  await page.getByRole("button", { name: "Shuffle" }).click();
  await wait(200);
  await next.click();
  await wait(60);
  assert.notEqual(await title(), "Synthetic Song 1", "the pre-shuffle head isn't shown as next");

  // A degraded first snapshot (no album, no duration), then the full one.
  const kept = await page.evaluate(async () => {
    const a = window.audit;
    const t = a.tracks[9];
    a.player.setState({ overrides: null });
    a.snapshot({ is_playing: true, progress_ms: 500, item: { ...t, duration_ms: 0, album: null } });
    a.snapshot({ is_playing: true, progress_ms: 1500, item: t });
    const item = a.player.getState().server.item;
    return { duration: item.duration_ms, album: item.album?.id ?? null };
  });
  assert.deepEqual(kept, { duration: 180000, album: "AuditAlbum" });
}
