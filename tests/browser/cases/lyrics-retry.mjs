// A provider failure is retryable (and never cached); an authoritative
// not-found is cached (for a while) and looks different.
export default async function ({ page, assert, snapshot, fixture, calls, clearCalls, wait, shot }) {
  const track = (i) => ({ id: `AuditTrack${i}`, uri: `spotify:track:AuditTrack${i}`, name: `Synthetic Song ${i}`, artists: [{ id: "ArtistFirst", name: "First Artist" }], album: null, duration_ms: 180000 });

  await fixture({ fail: { get_lyrics: true } });
  await clearCalls();
  await snapshot({ item: track(1) });
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  assert.match(await page.locator(".lyrics-none__title").textContent(), /unavailable right now/);
  assert.equal((await calls("get_lyrics")).length, 1);
  await shot("failed");

  await fixture({ fail: { get_lyrics: false } });
  await retry.click();
  await page.locator(".lyric-line").first().waitFor();
  assert.equal((await calls("get_lyrics")).length, 2);

  await fixture({ fail: { get_lyrics: true } });
  await snapshot({ item: track(2) });
  await retry.waitFor();
  await fixture({ fail: { get_lyrics: false } });
  await clearCalls();
  await snapshot({ item: track(1) });
  await page.locator(".lyric-line").first().waitFor();
  assert.equal((await calls("get_lyrics")).length, 0, "found lyrics served from cache");
  await snapshot({ item: track(2) });
  await page.locator(".lyric-line").first().waitFor();
  assert.equal((await calls("get_lyrics")).length, 1);

  await page.evaluate(() => window.audit.set({ lyrics: null }));
  await clearCalls();
  await snapshot({ item: track(3) });
  await page.locator(".lyrics-none__title", { hasText: "No lyrics for this track" }).waitFor();
  assert.equal(await retry.count(), 0, "not-found offers no retry");
  await snapshot({ item: track(1) });
  await page.locator(".lyric-line").first().waitFor();
  await snapshot({ item: track(3) });
  await page.locator(".lyrics-none__title", { hasText: "No lyrics for this track" }).waitFor();
  await wait(100);
  assert.equal((await calls("get_lyrics")).length, 1, "not-found is cached within its TTL");
}
