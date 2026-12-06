// B14: an optimistic pause holds the position the user saw (server base +
// elapsed), and resume continues from there — no snap back to the base.
export default async function ({ page, assert, snapshot, wait }) {
  const shownMs = () => page.evaluate(() => Number(document.querySelector('[aria-label="Playback position"]').getAttribute("aria-valuenow")));
  // Playing from 30s, and the snapshot is already 4s old. (serverAt is a
  // performance.now() stamp and must stay positive — let the page age first.)
  await page.waitForFunction(() => performance.now() > 4500, null, { timeout: 10000 });
  await snapshot({ progress_ms: 30000, is_playing: true });
  await page.evaluate(() => window.audit.player.setState({ serverAt: performance.now() - 4000 }));
  await wait(150);
  const before = await shownMs();
  assert.ok(before >= 34000 && before < 34500, `interpolated ${before}`);

  await page.getByRole("button", { name: "Pause" }).click();
  await wait(100);
  const paused = await shownMs();
  assert.ok(paused >= 34000 && paused < 34500, `pause keeps ${paused}`);
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:34");
  await wait(1000);
  assert.equal(await shownMs(), paused, "paused position does not drift");

  await page.getByRole("button", { name: "Play" }).click();
  await wait(600);
  const resumed = await shownMs();
  assert.ok(resumed >= paused + 500 && resumed < paused + 900, `resume continues from the anchor (${resumed})`);
}
