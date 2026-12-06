// B16: Next swaps optimistically only while the queue hint is fresh, and the
// queue panel's own fetch feeds the same hint.
export default async function ({ page, assert, snapshot, open, close, calls, clearCalls, wait }) {
  const title = () => page.locator(".art-col__title, .rest-hero__title, .art-portrait__title").textContent();
  const hint = () => page.evaluate(() => window.audit.player.getState().nextTrack?.name ?? null);
  await page.waitForFunction(() => window.audit.player.getState().nextTrack !== null);
  assert.equal(await hint(), "Synthetic Song 1");

  // Fresh hint (fetched at boot): instant swap.
  await clearCalls();
  await page.getByRole("button", { name: "Next" }).click();
  await wait(50);
  assert.equal(await title(), "Synthetic Song 1", "optimistic swap");
  assert.equal((await calls("next_track")).length, 1);

  // Confirm with a real track change (also refreshes the hint), then age it.
  await snapshot({ item: window_track(1) });
  await page.waitForFunction(() => window.audit.player.getState().nextTrack?.name === "Synthetic Song 1");
  await page.evaluate(() => window.audit.player.setState({ nextTrackAt: performance.now() - 11000 }));
  await clearCalls();
  await page.getByRole("button", { name: "Next" }).click();
  await wait(50);
  assert.equal(await title(), "Synthetic Song 1", "stale hint: no swap, wait for the snapshot");
  assert.equal((await calls("next_track")).length, 1, "the command still goes out");
  assert.equal(await page.evaluate(() => window.audit.player.getState().overrides), null);

  // The queue panel's fetch is the same truth: Spotify reordered the queue.
  await page.evaluate(() => window.audit.set({ queue: { currently_playing: window.audit.tracks[1], queue: [window.audit.tracks[5]] } }));
  await open("queue");
  await page.locator(".q-row", { hasText: "Synthetic Song 5" }).waitFor();
  assert.equal(await hint(), "Synthetic Song 5");
  const fresh = await page.evaluate(() => performance.now() - window.audit.player.getState().nextTrackAt);
  assert.ok(fresh < 5000, `hint refreshed by the panel (${fresh}ms old)`);
  await close();
  await page.getByRole("button", { name: "Next" }).click();
  await wait(50);
  assert.equal(await title(), "Synthetic Song 5");
}

function window_track(i) {
  // Evaluated in the case (node): mirror the fixture's track shape.
  return { id: `AuditTrack${i}`, uri: `spotify:track:AuditTrack${i}`, name: `Synthetic Song ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: 180000 };
}
