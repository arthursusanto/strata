// The canvas clocks under a Spotify page: the page hides the scene, so the
// lyric clock (word fill, active line, the line glide it triggers) and the
// scrub bar stop ticking while it is open — natively they kept a hidden
// lyric glide and progress renders running at ~4% of a core (2026-10-25) —
// and both pick up at the live position the moment it closes.
export default async function ({ page, assert, wait }) {
  await page.evaluate(() => window.audit.snapshot({ is_playing: true, progress_ms: 30000 }));
  await page.locator(".lyric-line--active").waitFor();
  await page.evaluate(() => {
    window.clockTicks = 0;
    window.stopClockCount = window.audit.lyricsClock(() => window.clockTicks++);
  });
  const ticksOver = async (ms) => {
    const before = await page.evaluate(() => window.clockTicks);
    await wait(ms);
    return (await page.evaluate(() => window.clockTicks)) - before;
  };
  const scrub = () => page.locator('[aria-label="Playback position"]').getAttribute("aria-valuenow");
  const scrubMoves = async (ms) => {
    const before = await scrub();
    await wait(ms);
    return (await scrub()) !== before;
  };

  // Playing on the canvas: both clocks run.
  assert.ok((await ticksOver(1200)) >= 3, "the lyric clock ticks while the canvas shows");
  assert.ok(await scrubMoves(600), "the scrub bar moves while the canvas shows");

  // A page covers the scene: both stop.
  await page.evaluate(() =>
    window.audit.ui.getState().openOverlay({ kind: "spotify", page: { kind: "album", id: "AuditAlbum", name: "Synthetic Album" } }),
  );
  await page.locator(".scene--covered").waitFor({ state: "attached" });
  await wait(300); // a tick already queued may still land
  assert.equal(await ticksOver(1200), 0, "no lyric ticks under a Spotify page");
  assert.ok(!(await scrubMoves(600)), "no scrub renders under a Spotify page");

  // Closed: both resume, at the live position.
  await page.evaluate(() => window.audit.ui.getState().closeOverlay());
  await page.locator(".scene--covered").waitFor({ state: "detached" });
  assert.ok((await ticksOver(1200)) >= 3, "the lyric clock resumes when the page closes");
  assert.ok(await scrubMoves(600), "the scrub bar resumes when the page closes");
  const live = await page.evaluate(() => window.audit.lyricsNow());
  assert.ok(live > 30000 + 3000, `the lyric clock is at the live position (${Math.round(live)} ms)`);

  await page.evaluate(() => window.stopClockCount());
}
