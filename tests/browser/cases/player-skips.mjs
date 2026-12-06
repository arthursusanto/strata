// Next, Previous and the next-track hint. Next shows the queued track at
// once; Previous restarts the song once 3 s in and goes back before that.
export default async function ({ page, assert, snapshot, open, close, calls, clearCalls }) {
  const title = () => page.locator(".art-col__title").textContent();
  const titled = (name) => page.locator(".art-col__title", { hasText: name }).waitFor();
  const next = page.getByRole("button", { name: "Next" });
  const prev = page.getByRole("button", { name: "Previous" });
  const track = (i) => page.evaluate((i) => window.audit.tracks[i], i);
  const sentCount = (cmd, n) => page.waitForFunction(({ cmd, n }) => window.audit.calls.filter((c) => c.cmd === cmd).length >= n, { cmd, n });
  const settle = () => page.evaluate(() => window.audit.player.setState({ overrides: null }));
  await sentCount("get_queue", 1);
  await snapshot({ is_playing: true });

  await next.click();
  await titled("Synthetic Song 1");
  await next.click();
  await sentCount("next_track", 2);
  assert.equal(await title(), "Synthetic Song 1", "no flash back to the song skipped from");
  await snapshot({ is_playing: true, item: await track(2) });
  await titled("Synthetic Song 2");

  await settle();
  await page.evaluate(() => window.audit.set({ queue: { currently_playing: window.audit.tracks[2], queue: [window.audit.tracks[5]] } }));
  await open("queue");
  await page.locator(".q-row", { hasText: "Synthetic Song 5" }).waitFor();
  await close();
  await next.click();
  await titled("Synthetic Song 5");

  // Playwright marks a held key's repeats `repeat`.
  await settle();
  await snapshot({ is_playing: true, item: await track(0) });
  await page.locator("body").click({ position: { x: 5, y: 500 } });
  await clearCalls();
  await page.keyboard.down("Control");
  for (let i = 0; i < 10; i++) await page.keyboard.down("ArrowRight");
  await page.keyboard.up("ArrowRight");
  await page.keyboard.up("Control");
  await sentCount("next_track", 1);
  assert.equal((await calls("next_track")).length, 1, "one skip per press");

  await settle();
  await page.evaluate(() => window.audit.set({ queue: { currently_playing: window.audit.tracks[6], queue: [window.audit.tracks[1]] } }));
  await clearCalls();
  await snapshot({ is_playing: true, item: await track(6) });
  await sentCount("get_queue", 1);
  await page.getByRole("button", { name: "Shuffle" }).click();
  await sentCount("set_shuffle", 1);
  await next.click();
  await sentCount("next_track", 1);
  assert.notEqual(await title(), "Synthetic Song 1", "the pre-shuffle head isn't shown as next");

  await settle();
  const full = await track(9);
  await snapshot({ is_playing: false, progress_ms: 500, item: { ...full, duration_ms: 0, album: null } });
  await snapshot({ is_playing: false, progress_ms: 1500, item: full });
  await titled("Synthetic Song 9");
  await page.locator(".np-line:not(.np-line--artist)", { hasText: "Synthetic Album" }).waitFor();
  assert.equal(await page.getByRole("slider", { name: "Playback position" }).getAttribute("aria-valuemax"), "180000");

  await snapshot({ item: full, progress_ms: 30000, is_playing: true });
  await clearCalls();
  await prev.click();
  await sentCount("seek", 1);
  assert.deepEqual((await calls("seek")).map((c) => c.args.positionMs), [0]);
  assert.equal((await calls("previous_track")).length, 0, "a restart also went back a track");
  await page.locator(".scrub__time", { hasText: "0:00" }).first().waitFor();
  await settle();
  await snapshot({ item: full, progress_ms: 1000, is_playing: false });
  await clearCalls();
  await prev.click();
  await sentCount("previous_track", 1);
  assert.equal((await calls("seek")).length, 0, "going back a track also seeked");
}
