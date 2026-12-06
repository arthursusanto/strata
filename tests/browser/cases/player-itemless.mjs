// A snapshot with no track is the DJ only under the DJ's context. A client
// stopped with nothing loaded is nothing playing (the canvas keeps the last
// track, Play revives it); something playing that Spotify names no track
// for says so. Each used to show the DJ's "Cueing up what's next…" (owner,
// 2026-12-05: stopping the player, or moving playback to a phone).
const DJ = { uri: "spotify:playlist:37i9dQZF1EYkqdzj48dyYq", type: "playlist" };

export default async function ({ page, assert, snapshot, shot }) {
  const title = () => page.locator(".art-col__title").textContent();
  const d = await page.evaluate(() => window.audit.defaults.playback);
  await snapshot({ is_playing: true, progress_ms: 42000 });

  // Stopped, nothing loaded: the last track stays, in the cached canvas.
  await snapshot({ item: null, context: null, is_playing: false, progress_ms: 0 });
  await page.locator(".scrub__hit[style]").waitFor();
  assert.equal(await title(), "Synthetic Song 0");
  assert.equal(await page.locator(".dj-art").count(), 0);
  assert.equal(await page.locator(".scrub__time").first().textContent(), "0:42");
  await shot("stopped");

  // Playing, unnamed.
  await snapshot({ item: null, context: null, is_playing: true });
  await page.locator(".art-col__cover--unnamed").waitFor();
  assert.equal(await title(), "Playing");
  assert.equal(await page.locator(".dj-art").count(), 0);
  await shot("unnamed");

  // The DJ: talking, then paused between songs.
  await snapshot({ item: null, context: DJ, is_playing: true });
  await page.locator(".art-col .dj-art").waitFor();
  assert.equal(await page.locator(".art-col__meta").textContent(), "Cueing up what's next…");
  await shot("dj");
  await snapshot({ item: null, context: DJ, is_playing: false });
  await page.getByText("Paused between songs").waitFor();

  // The DJ's song: the song, not the DJ's art.
  const djArt = () => page.locator(".art-col .dj-art").count();
  await snapshot({ item: d.item, context: DJ, is_playing: true, progress_ms: 1000 });
  await page.locator(".art-col__title", { hasText: d.item.name }).waitFor();
  assert.equal(await djArt(), 0, "a DJ song shows its own cover");

  // Stopped right after the DJ, and paused with no track under a playlist:
  // both keep the last track.
  for (const context of [null, { uri: "spotify:playlist:AuditPlaylist", type: "playlist" }]) {
    await snapshot({ item: d.item, context: DJ, is_playing: true, progress_ms: 1000 });
    await snapshot({ item: null, context, is_playing: false, progress_ms: 0 });
    await page.locator(".scrub__hit[style]").waitFor();
    assert.equal(await title(), d.item.name);
    assert.equal(await djArt(), 0, `stopped, context ${context?.uri}`);
  }

  // Playback moves to a phone: no track for a poll, then the track there.
  const phone = { ...d.device, id: "phone", name: "Audit Phone", device_type: "Smartphone", is_this_computer: false };
  await snapshot({ context: null, is_playing: true, progress_ms: 30000 });
  await snapshot({ item: null, context: null, is_playing: true, device: phone });
  await page.locator(".art-col__cover--unnamed").waitFor();
  assert.equal(await djArt(), 0, "moving to a phone");
  await snapshot({ context: null, is_playing: true, progress_ms: 31000, device: phone });
  await page.locator(".device-line", { hasText: "Audit Phone" }).waitFor();
  assert.equal(await title(), d.item.name);
  assert.equal(await djArt(), 0, "playing on the phone");

  // The DJ button when the DJ never starts: its screen goes within 8 s.
  await page.evaluate(
    (uri) => window.audit.ui.getState().setDjPending({ fromUri: uri, at: Date.now() - 7000 }),
    d.item.uri,
  );
  await page.locator(".art-col .dj-art").waitFor();
  await page.locator(".art-col .dj-art").waitFor({ state: "detached", timeout: 3000 });
  assert.equal(await title(), d.item.name);
}
